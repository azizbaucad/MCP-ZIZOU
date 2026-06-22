/**
 * Tool: delegate_task
 *
 * The WRITE-ENABLED delegation tool — Codex acts as a full coding agent.
 * Unlike the analysis tools (which run `--sandbox read-only`), this runs Codex
 * with `--sandbox workspace-write` (default) so it can actually create/modify
 * files and run commands (build, tests, lint) inside the workspace.
 *
 * This is the fix for "the bridge could only read": delegating an
 * implementation now works because Codex is no longer confined to read-only.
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
import { config } from "../config/env.js";
import { agentRouter } from "../services/agentRouter.js";
import { resolveWorkspace } from "../utils/files.js";
import {
  enforcePromptLimit,
  ok,
  handler,
  TargetSelector,
  isAuto,
  type TargetSelection,
} from "./shared.js";
import type { CodexSandbox } from "../types/index.js";

const inputSchema = {
  target: TargetSelector,
  task: z
    .string()
    .min(1)
    .describe("The implementation task, e.g. 'Add a /health endpoint and a test for it'."),
  workspace: z
    .string()
    .optional()
    .describe("Workspace sub-directory Codex should work in (inside the sandbox root)."),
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
    .describe("If true, instruct Codex to run the project's tests after implementing."),
};

const outputSchema = {
  result: z.string().describe("Codex's narrative of what it implemented."),
  sandbox: z.string().describe("The sandbox level used."),
  changedFiles: z
    .array(z.string())
    .describe("Files changed, from `git status` after the run (empty if not a git repo)."),
  diffStat: z.string().describe("`git diff --stat` after the run, when available."),
  backend: z.string(),
};

const IMPLEMENT_SYSTEM =
  "You are Codex, acting as an autonomous coding agent delegated by Claude " +
  "Code. You MAY create and edit files and run commands within the workspace " +
  "to complete the task. Make the smallest correct change, follow the existing " +
  "code style, and do not touch unrelated files. When done, summarize precisely " +
  "what you changed (files + rationale). Keep the summary concise.";

export function registerDelegateTask(server: McpServer): void {
  server.registerTool(
    "delegate_task",
    {
      title: "Delegate Task (write-enabled)",
      description:
        "Delegate a write-enabled task to the chosen agent as a full coding agent: it " +
        "edits files and runs commands in the workspace (sandbox workspace-write " +
        "by default). Returns a summary plus the git diff of changes. This is " +
        "the explicit write path — Claude decides when to invoke it.",
      inputSchema,
      outputSchema,
    },
    handler<{
      target: TargetSelection;
      task: string;
      workspace?: string;
      sandbox?: CodexSandbox;
      runTests?: boolean;
    }>("delegate_task", async (args) => {
      enforcePromptLimit(args.task, "task");
      const cwd = resolveWorkspace(args.workspace);
      const sandbox: CodexSandbox = args.sandbox ?? "workspace-write";

      // Snapshot the workspace BEFORE the run so we can still report what changed
      // when `cwd` is not a git repo (git summary would otherwise come back empty
      // and Claude would have no way to review Codex's edits).
      const beforeSnapshot = await snapshotWorkspace(cwd);

      const prompt =
        `Task: ${args.task}\n\n` +
        `Work directly in the current workspace. Implement the change end to end.` +
        (args.runTests
          ? " After implementing, run the project's test suite and report the result."
          : "") +
        "\nWhen finished, list every file you created or modified.";

      const callArgs = {
        system: IMPLEMENT_SYSTEM,
        prompt,
        sandbox,
        cwd,
        // Full coding-agent run — use the long agent budget, not the 120s
        // quick-call timeout, so real implementations aren't killed mid-edit.
        timeoutMs: config.agentTimeoutMs,
      };
      const result = isAuto(args.target)
        ? await agentRouter.route(
            { kind: "implement", prompt: args.task, sandbox },
            callArgs,
          )
        : await agentRouter.complete(args.target, callArgs);

      // Best-effort: report what changed on disk. Prefer git (rich diff stat);
      // fall back to a filesystem snapshot diff when cwd is not a git repo.
      let { changedFiles, diffStat } = await gitChangeSummary(cwd);
      if (changedFiles.length === 0) {
        const afterSnapshot = await snapshotWorkspace(cwd);
        const fsChanged = diffSnapshots(beforeSnapshot, afterSnapshot);
        if (fsChanged.length > 0) {
          changedFiles = fsChanged.map((c) => c.file);
          diffStat =
            fsChanged.map((c) => ` ${c.status}  ${c.file}`).join("\n") +
            `\n (filesystem snapshot — workspace is not a git repo)`;
        }
      }

      const human =
        `[delegate_task / ${sandbox} / ${result.backend}]\n` +
        `${result.text}\n\n` +
        (changedFiles.length
          ? `Changed files:\n${diffStat}`
          : "No git-tracked changes detected (or not a git repo).");

      return ok(
        {
          result: result.text,
          sandbox,
          changedFiles,
          diffStat,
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
 * The fingerprint (`mtimeMs:size`) is enough to detect content changes between
 * two runs without reading file bodies. Bounded by `maxEntries` and skips
 * generated/dependency directories so it stays fast even in large workspaces.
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
