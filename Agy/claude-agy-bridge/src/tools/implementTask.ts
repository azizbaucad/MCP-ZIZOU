/**
 * Tool: implement_task
 *
 * The WRITE-ENABLED delegation tool — Agy acts as a full coding agent.
 * Unlike the analysis tools (which run `--sandbox read-only`), this runs Agy
 * with `--sandbox workspace-write` (default) so it can actually create/modify
 * files and run commands (build, tests, lint) inside the workspace.
 *
 * This is the fix for "the bridge could only read": delegating an
 * implementation now works because Agy is no longer confined to read-only.
 *
 * Claude remains the orchestrator: it decides WHEN to call this, scopes the
 * task and `workspace`, and reviews the resulting changes (the tool reports the
 * post-run `git` diff/status when the workspace is a git repo).
 *
 * `sandbox` levels:
 *   - workspace-write   (default) writes + commands confined to the workspace
 *   - read-only         dry/plan only (no writes)
 *   - danger-full-access no sandbox, full disk/network — opt-in, use carefully
 */

import { spawn } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agyProvider } from "../services/agyProvider.js";
import { config } from "../config/env.js";
import { resolveWorkspace } from "../utils/files.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";
import type { AgySandbox } from "../types/index.js";

const inputSchema = {
  task: z
    .string()
    .min(1)
    .describe("The implementation task, e.g. 'Add a /health endpoint and a test for it'."),
  workspace: z
    .string()
    .optional()
    .describe("Workspace sub-directory Agy should work in (inside the sandbox root)."),
  sandbox: z
    .enum(["read-only", "workspace-write", "danger-full-access"])
    .optional()
    .describe(
      "Permission level. Defaults to workspace-write (can edit files + run " +
        "commands in the workspace). 'danger-full-access' removes the sandbox.",
    ),
  runTests: z
    .boolean()
    .default(false)
    .describe("If true, instruct Agy to run the project's tests after implementing."),
};

const outputSchema = {
  result: z.string().describe("Agy's narrative of what it implemented (capped for token economy)."),
  sandbox: z.string().describe("The sandbox level used."),
  changedFiles: z
    .array(z.string())
    .describe("Files changed, from `git status` after the run (empty if not a git repo)."),
  diffStat: z.string().describe("`git diff --stat` after the run, when available."),
  incomplete: z
    .boolean()
    .describe(
      "True when the run almost certainly did NOT finish: a write-enabled task " +
        "produced no git changes and/or Agy returned an interim 'pausing / will " +
        "continue' narration instead of a final answer. Treat the result as " +
        "unreliable — re-run (raise AGENT_TIMEOUT_MS) or finish the edit directly.",
    ),
  backend: z.string(),
};

/**
 * Token economy: the authoritative signal for a write task is the git diff, not
 * Agy's prose. Cap the narrative so a long, rambling reply can't balloon the
 * tokens returned to Claude on every call.
 */
const MAX_RESULT_CHARS = 4_000;

/**
 * When a run is INCOMPLETE (no git changes and/or an interim pause narration),
 * Agy's prose has no value — the ground truth (the diff) is empty, and the text
 * is just a "I'll continue later" ramble. Returning the full 4 KB narrative on
 * that failure mode burns Claude's tokens for nothing, so cap it hard. The
 * structured `incomplete` flag + the short snippet are all the orchestrator
 * needs to decide its next move.
 */
const MAX_INCOMPLETE_RESULT_CHARS = 400;

/**
 * Heuristic: does this text read like an INTERIM step (Agy narrating that it
 * will pause / resume later) rather than a finished answer? agy print-mode can
 * exit after emitting such a step, and the conversation reader then scrapes it
 * as if it were the final reply — making a no-op look like success.
 */
function looksInterim(text: string): boolean {
  const t = text.toLowerCase();
  return (
    /\b(i('| wi)ll|i am going to|let me)\s+(pause|continue|resume|wait)\b/.test(t) ||
    /\bwake me\b/.test(t) ||
    /\bautomatically (wake|resume|continue)\b/.test(t) ||
    /\bpaus(e|ing) (execution|briefly)\b/.test(t) ||
    /\bwill (continue|resume|run) (in the background|when|after)\b/.test(t) ||
    // agy print-mode also exits after narrating that it will *await a tool/command*
    // (e.g. "I will wait for the file search command to finish and report back").
    /\bwait(ing)? for [^.]{0,60}\b(command|search|tool|task|process|result)s?\b[^.]{0,30}\b(to )?(finish|complete|return|come back)\b/.test(t) ||
    /\b(i('| wi)ll|i'll)\s+report back\b/.test(t) ||
    /\bin the background\b/.test(t)
  );
}

function capText(text: string, limit: number = MAX_RESULT_CHARS): string {
  if (text.length <= limit) return text;
  return (
    text.slice(0, limit) +
    `\n\n…[truncated ${text.length - limit} chars — rely on the git diff for ground truth]`
  );
}

const IMPLEMENT_SYSTEM =
  "You are Agy, acting as an autonomous coding agent delegated by Claude " +
  "Code. You MAY create and edit files and run commands within the workspace " +
  "to complete the task. Make the smallest correct change, follow the existing " +
  "code style, and do not touch unrelated files. " +
  // Anti-no-op directive: agy print-mode otherwise tends to emit an interim
  // "I'll continue/wait in the background" step and exit WITHOUT editing — the
  // single biggest failure mode this bridge sees. Forbid it explicitly.
  "Complete the WHOLE task synchronously in this one run before you reply. Do " +
  "NOT pause, defer, schedule background/async work, or say you will continue " +
  "later — there is no later run. Apply every file edit now. " +
  "When done, summarize precisely what you changed (files + rationale). Keep " +
  "the summary concise.";

/** Appended on a retry after a detected no-op/interim exit. */
const RETRY_REINFORCEMENT =
  "\n\nNOTE: a previous attempt produced NO file changes or paused early. Do " +
  "not plan or narrate — make the actual edits to the files now, in this run, " +
  "then list the files you changed.";

export function registerImplementTask(server: McpServer): void {
  server.registerTool(
    "implement_task",
    {
      title: "Implement Task (write-enabled)",
      description:
        "Delegate an implementation task to Agy as a full coding agent: it " +
        "edits files and runs commands in the workspace (sandbox workspace-write " +
        "by default). Returns a summary plus the git diff of changes. This is " +
        "the explicit write path — Claude decides when to invoke it.",
      inputSchema,
      outputSchema,
    },
    handler<{
      task: string;
      workspace?: string;
      sandbox?: AgySandbox;
      runTests?: boolean;
    }>("implement_task", async (args) => {
      enforcePromptLimit(args.task, "task");
      const cwd = resolveWorkspace(args.workspace);
      const sandbox: AgySandbox = args.sandbox ?? "workspace-write";

      const basePrompt =
        `Task: ${args.task}\n\n` +
        `Work directly in the current workspace. Implement the change end to end.` +
        (args.runTests
          ? " After implementing, run the project's test suite and report the result."
          : "") +
        "\nWhen finished, list every file you created or modified.";

      // A write-enabled run that changed nothing, or that returned an interim
      // "I'll pause/resume" narration, almost certainly did not finish.
      const isIncomplete = (text: string, files: string[]): boolean =>
        (sandbox !== "read-only" && files.length === 0) || looksInterim(text);

      // Run agy, then auto-retry on a detected no-op/interim exit. Retrying here
      // (rather than returning a failure for Claude to re-issue) keeps the work
      // on agy's side and saves Claude a full tool round-trip — the token win.
      const maxAttempts = 1 + (sandbox === "read-only" ? 0 : config.agentAutoRetries);
      let result!: Awaited<ReturnType<typeof agyProvider.complete>>;
      let changedFiles: string[] = [];
      let diffStat = "";
      let incomplete = false;
      let attempts = 0;

      // Snapshot the workspace ONCE before the run so we can detect changes even
      // when `cwd` is not a git repo. Without this, `changedFiles` stayed empty
      // in non-git workspaces and `isIncomplete` mis-flagged successful runs as
      // no-ops — triggering needless auto-retries and a false "INCOMPLETE" warning.
      const beforeSnapshot = await snapshotWorkspace(cwd);

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        attempts = attempt + 1;
        result = await agyProvider.complete({
          system: IMPLEMENT_SYSTEM,
          prompt: attempt === 0 ? basePrompt : basePrompt + RETRY_REINFORCEMENT,
          sandbox,
          cwd,
          // Full coding-agent run — use the long agent budget, not the 120s
          // quick-call timeout, so real implementations aren't killed mid-edit.
          timeoutMs: config.agentTimeoutMs,
        });

        // Best-effort: report what changed on disk. Prefer git; fall back to a
        // filesystem snapshot diff when `cwd` is not a git repo.
        ({ changedFiles, diffStat } = await gitChangeSummary(cwd));
        if (changedFiles.length === 0) {
          const fsChanged = diffSnapshots(
            beforeSnapshot,
            await snapshotWorkspace(cwd),
          );
          if (fsChanged.length > 0) {
            changedFiles = fsChanged.map((c) => c.file);
            diffStat =
              fsChanged.map((c) => ` ${c.status}  ${c.file}`).join("\n") +
              `\n (filesystem snapshot — workspace is not a git repo)`;
          }
        }
        incomplete = isIncomplete(result.text, changedFiles);
        if (!incomplete) break;
      }

      // Token economy: on an incomplete/no-op run the narrative is worthless —
      // cap it hard so a flaky agy pause can't balloon the tokens sent to Claude.
      const cappedNarrative = capText(
        result.text,
        incomplete ? MAX_INCOMPLETE_RESULT_CHARS : MAX_RESULT_CHARS,
      );

      const triedNote =
        attempts > 1 ? ` (after ${attempts} attempts incl. auto-retry)` : "";
      const warning = incomplete
        ? `⚠ INCOMPLETE${triedNote}: ${
            changedFiles.length === 0
              ? "no git-tracked changes were produced"
              : "Agy returned an interim 'pausing/resuming' message"
          }. Auto-retry did not recover it — finish the edit directly rather than ` +
          `re-calling, or raise AGENT_TIMEOUT_MS for a genuinely long task. Do not ` +
          `trust this as success.\n\n`
        : "";

      // Token economy: the narrative lives in structuredContent.result; do NOT
      // repeat it in the human text. content.text carries only the status line,
      // any warning, and the diffStat (the authoritative ground truth).
      const human =
        `[implement_task / ${sandbox} / ${result.backend}]\n` +
        warning +
        (changedFiles.length
          ? `Changed files:\n${diffStat}`
          : "No git-tracked changes detected (or not a git repo).");

      return ok(
        {
          result: cappedNarrative,
          sandbox,
          changedFiles,
          diffStat,
          incomplete,
          backend: result.backend,
        },
        human,
      );
    }),
  );
}

/** Run `git status --porcelain` + `git diff --stat` in `cwd`; tolerate non-repos. */
async function gitChangeSummary(
  cwd: string,
): Promise<{ changedFiles: string[]; diffStat: string }> {
  const status = await runGit(["status", "--porcelain"], cwd);
  if (status.code !== 0) return { changedFiles: [], diffStat: "" };

  const changedFiles = status.stdout
    .split(/\r?\n/)
    .map((l) => l.slice(3).trim())
    .filter((l) => l.length > 0);

  const diff = await runGit(["diff", "--stat"], cwd);
  return { changedFiles, diffStat: diff.stdout.trim() };
}

/** Directories never worth scanning for a change snapshot (huge / generated). */
const SNAPSHOT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  "dist",
  "build",
  "out",
  ".cache",
  ".turbo",
  ".parcel-cache",
  "coverage",
  ".venv",
  "__pycache__",
]);

/**
 * Build a `relativePath -> fingerprint` map of regular files under `root`.
 * The fingerprint (`mtimeMs:size`) detects content changes between two runs
 * without reading file bodies. Bounded by `maxEntries` and skips generated /
 * dependency directories so it stays fast even in large workspaces.
 */
async function snapshotWorkspace(
  root: string,
  maxEntries = 20_000,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const stack: string[] = [root];
  while (stack.length > 0 && out.size < maxEntries) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // unreadable dir — skip
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SNAPSHOT_IGNORED_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile()) {
        try {
          const s = await stat(full);
          out.set(path.relative(root, full), `${s.mtimeMs}:${s.size}`);
        } catch {
          /* file vanished mid-scan — ignore */
        }
        if (out.size >= maxEntries) break;
      }
    }
  }
  return out;
}

/** Compare two workspace snapshots into a list of added/modified/deleted files. */
function diffSnapshots(
  before: Map<string, string>,
  after: Map<string, string>,
): Array<{ file: string; status: "added" | "modified" | "deleted" }> {
  const changes: Array<{
    file: string;
    status: "added" | "modified" | "deleted";
  }> = [];
  for (const [file, fp] of after) {
    const prev = before.get(file);
    if (prev === undefined) changes.push({ file, status: "added" });
    else if (prev !== fp) changes.push({ file, status: "modified" });
  }
  for (const file of before.keys()) {
    if (!after.has(file)) changes.push({ file, status: "deleted" });
  }
  return changes.sort((a, b) => a.file.localeCompare(b.file));
}

function runGit(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      shell: false,
      windowsHide: process.platform === "win32",
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", () => resolve({ code: -1, stdout, stderr }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}
