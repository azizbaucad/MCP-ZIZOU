/**
 * Claude CLI backend (reverse bridge).
 *
 * Drives the Claude Code CLI in non-interactive print mode (`claude -p`) using
 * the user's existing login — NO API key required. This is the backend for the
 * *reverse* bridges (codex-claude-bridge / agy-claude-bridge): an agent such as
 * Codex or Agy calls this MCP, which delegates the work to Claude and returns
 * the result.
 *
 * Robustness decisions (mirroring the forward bridges):
 *  - The prompt is delivered over **stdin**, never as a shell argument, so its
 *    contents can't break quoting or inject commands, and we sidestep Windows
 *    command-length limits.
 *  - `--output-format json` gives a deterministic, parseable result envelope
 *    instead of scraping free-form stdout.
 *  - The sandbox level maps to Claude's `--permission-mode`:
 *      read-only        -> default            (analysis; no autonomous edits)
 *      workspace-write  -> bypassPermissions  (full coding agent in the cwd)
 *      danger-full-access -> --dangerously-skip-permissions (no sandbox)
 *  - On timeout we RESOLVE (not reject) with a `timedOut` flag: Claude often
 *    finishes writing files before the CLI returns, so the workspace diff stays
 *    the source of truth instead of a hard failure masking completed work.
 *  - On Windows the `claude` launcher may be a shim, which Node can only run via
 *    a shell, so we enable `shell` on win32 and quote path-like arguments.
 */

import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BackendError } from "../utils/errors.js";
import type {
  CodexBackend,
  CodexSandbox,
  CompleteArgs,
  CompletionResult,
} from "../types/index.js";

const IS_WINDOWS = process.platform === "win32";

/**
 * Map a sandbox level to the Claude `-p` permission flags. Variadic flags
 * (`--add-dir`) are emitted LAST by the caller so trailing values aren't eaten.
 */
function permissionFlags(level: CodexSandbox, cwd: string): string[] {
  switch (level) {
    case "read-only":
      // Analysis only. In print mode Claude cannot get interactive approval, so
      // edit/command tools are effectively unavailable — safe for ask/review.
      return ["--permission-mode", "default"];
    case "workspace-write":
      // Full coding agent: edits + commands inside the working directory.
      return ["--permission-mode", "bypassPermissions", "--add-dir", cwd];
    case "danger-full-access":
      // No sandbox, no approvals — full disk/network. Opt-in.
      return ["--dangerously-skip-permissions", "--add-dir", cwd];
  }
}

/** Flags applied to every `claude -p` invocation. */
const BASE_FLAGS = ["-p", "--output-format", "json"];

export class ClaudeCliService implements CodexBackend {
  readonly name = "claude-cli" as const;
  private availabilityCache: boolean | undefined;

  /** Detect whether the configured Claude executable exists and runs. */
  async isAvailable(): Promise<boolean> {
    if (this.availabilityCache !== undefined) return this.availabilityCache;
    try {
      const { code } = await this.spawnClaude(
        ["--version"],
        undefined,
        15_000,
      );
      this.availabilityCache = code === 0;
    } catch (err) {
      logger.debug("Claude CLI not available", {
        path: config.claudeCliPath,
        error: err instanceof Error ? err.message : String(err),
      });
      this.availabilityCache = false;
    }
    return this.availabilityCache;
  }

  /** Run a single completion through `claude -p` and parse its JSON envelope. */
  async complete(args: CompleteArgs): Promise<CompletionResult> {
    const started = Date.now();
    const timeoutMs = args.timeoutMs ?? config.requestTimeoutMs;
    const sandbox = args.sandbox ?? config.codexSandbox;
    const cwd = args.cwd ?? config.workspaceRoot;

    // Per-call model (router-chosen for token economy) wins over the configured default.
    const model = args.model ?? config.claudeModel;
    const modelFlags = model ? ["--model", model] : [];
    // For read-only tools (ask / review / patch / run) we REPLACE Claude Code's
    // default coding-agent system prompt so Claude strictly follows our custom
    // persona/format (e.g. STRICT-JSON reviews); for write tools (implement_task)
    // we APPEND, keeping Claude's full autonomous coding-agent behaviour. The
    // system prompt is written to a TEMP FILE and passed via
    // `--system-prompt[-file]` because a multi-line system prompt (JSON schemas,
    // newlines, braces) passed as a raw CLI arg gets mangled by the Windows
    // shell — a file path is a single safe token. (The user prompt already
    // travels over stdin.)
    let systemTempDir: string | undefined;
    const systemFlags: string[] = [];
    if (args.system && args.system.trim() !== "") {
      systemTempDir = await mkdtemp(path.join(tmpdir(), "claude-bridge-"));
      const sysFile = path.join(systemTempDir, "system.txt");
      await writeFile(sysFile, args.system, "utf8");
      systemFlags.push(
        sandbox === "read-only"
          ? "--system-prompt-file"
          : "--append-system-prompt-file",
        sysFile,
      );
    }

    const cliArgs = [
      ...BASE_FLAGS,
      ...modelFlags,
      ...systemFlags,
      ...config.claudeCliExtraArgs,
      // Permission flags last: they may contain the variadic `--add-dir <cwd>`.
      ...permissionFlags(sandbox, cwd),
    ];

    logger.debug("Claude CLI request", {
      path: config.claudeCliPath,
      sandbox,
      cwd,
      argCount: cliArgs.length,
      timeoutMs,
    });

    try {
      const { stdout, stderr, code, timedOut } = await this.spawnClaude(
        cliArgs,
        args.prompt,
        timeoutMs,
        cwd,
      );

      if (code !== 0 && !timedOut) {
        const raw = stderr.trim() || stdout.trim() || "(no output)";
        const limit = detectUsageLimit(raw);
        throw new BackendError(
          limit ?? `claude exited with code ${code}: ${raw}`,
        );
      }

      // Parse the `--output-format json` envelope; fall back to raw stdout.
      let text = "";
      let usage: CompletionResult["usage"];
      try {
        const parsed = JSON.parse(stdout);
        if (parsed && parsed.is_error === true && !timedOut) {
          const msg =
            typeof parsed.result === "string"
              ? parsed.result
              : "(claude error)";
          const limit = detectUsageLimit(msg);
          throw new BackendError(limit ?? `Claude reported an error: ${msg}`);
        }
        text =
          typeof parsed?.result === "string" ? parsed.result : stdout.trim();
        if (parsed?.usage) {
          usage = {
            inputTokens: parsed.usage.input_tokens,
            outputTokens: parsed.usage.output_tokens,
          };
        }
      } catch (err) {
        if (err instanceof BackendError) throw err;
        text = stdout.trim();
      }

      if (timedOut) {
        text =
          (text ? `${text}\n\n` : "") +
          `⚠ claude reached the ${timeoutMs}ms timeout before returning. It often ` +
          `finishes writing files first — treat the workspace diff / changedFiles ` +
          `as the source of truth and verify the result rather than assuming failure.`;
      }

      const durationMs = Date.now() - started;
      logger.debug("Claude CLI response", {
        durationMs,
        outputChars: text.length,
        timedOut: Boolean(timedOut),
      });

      return {
        text,
        backend: this.name,
        model: model ?? "claude (cli)",
        usage,
        durationMs,
      };
    } finally {
      if (systemTempDir) {
        await rm(systemTempDir, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    }
  }

  /**
   * Spawn the Claude executable, pipe `stdin` (the prompt), enforce a timeout,
   * and collect stdout/stderr. On Windows we use a shell so a `claude.cmd`/shim
   * resolves; the prompt travels over stdin so it never affects quoting.
   */
  private spawnClaude(
    cliArgs: string[],
    stdin: string | undefined,
    timeoutMs: number,
    cwd: string = config.workspaceRoot,
  ): Promise<{
    stdout: string;
    stderr: string;
    code: number;
    timedOut?: boolean;
  }> {
    return new Promise((resolve, reject) => {
      const useShell = IS_WINDOWS;
      const finalArgs = useShell ? cliArgs.map(quoteIfNeeded) : cliArgs;

      const child = spawn(config.claudeCliPath, finalArgs, {
        cwd,
        shell: useShell,
        env: process.env,
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let settled = false;

      // Soft timeout: kill but RESOLVE so completed file edits aren't masked.
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        resolve({ stdout, stderr, code: -2, timedOut: true });
      }, timeoutMs);

      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(
          new BackendError(
            `Failed to launch Claude CLI "${config.claudeCliPath}": ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? -1 });
      });

      if (stdin !== undefined) {
        child.stdin.write(stdin);
      }
      child.stdin.end();
    });
  }
}

/** Quote an argument for safe use under a Windows shell if it has whitespace. */
function quoteIfNeeded(arg: string): string {
  if (arg === "" || /\s/.test(arg)) return `"${arg.replace(/"/g, '\\"')}"`;
  return arg;
}

/**
 * Detect a provider usage / rate-limit refusal in Claude output and normalize it
 * to a `RATE_LIMIT:`-prefixed message so the caller can fail over deterministically.
 */
export function detectUsageLimit(text: string): string | null {
  if (
    !/(usage limit|rate limit|quota|overloaded|too many requests|\b429\b)/i.test(
      text,
    )
  ) {
    return null;
  }
  const m = text.match(/(?:try again|retry)(?:[^0-9]{0,12})([0-9][0-9:.\sapm]*)/i);
  const when = m && m[1] ? ` Retry around ${m[1].trim()}.` : "";
  return (
    `RATE_LIMIT: Claude backend usage limit reached.${when} ` +
    `Wait before retrying.`
  );
}
