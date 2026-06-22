/**
 * Codex CLI backend.
 *
 * Drives the `codex` executable in non-interactive "exec" mode using the user's
 * existing login (e.g. a ChatGPT Plus account) — NO OpenAI API key required.
 *
 * Robustness decisions:
 *  - The prompt is delivered over **stdin** (`codex exec -`), never as a shell
 *    argument, so prompt contents can't break quoting or inject commands. This
 *    also sidesteps Windows command-length limits.
 *  - The agent's final message is captured via `--output-last-message <file>`,
 *    giving deterministic, noise-free output instead of scraping stdout.
 *  - `--sandbox read-only` enforces the project's core rule that Codex never
 *    writes to the repository.
 *  - On Windows the `codex` launcher is an npm shim (`codex.cmd`), which Node
 *    can only execute via a shell, so we enable `shell` on win32 and quote the
 *    handful of path arguments we pass.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
 * Map a sandbox level to the corresponding `codex exec` flags.
 *  - read-only        : `--sandbox read-only`
 *  - workspace-write  : `--sandbox workspace-write` (writes + commands inside cwd)
 *  - danger-full-access: `--dangerously-bypass-approvals-and-sandbox`
 *                        (no sandbox, no approval prompts — full access)
 */
function sandboxFlags(level: CodexSandbox): string[] {
  switch (level) {
    case "read-only":
      return ["--sandbox", "read-only"];
    case "workspace-write":
      return ["--sandbox", "workspace-write"];
    case "danger-full-access":
      return ["--dangerously-bypass-approvals-and-sandbox"];
  }
}

/** Flags applied to every `codex exec` invocation regardless of sandbox. */
const BASE_EXEC_FLAGS = [
  "--skip-git-repo-check", // the workspace may not be a git repo
  "--color",
  "never", // no ANSI escapes in captured output
];

export class CodexCliService implements CodexBackend {
  readonly name = "codex-cli" as const;
  /** Cache the availability probe so we don't spawn `--version` repeatedly. */
  private availabilityCache: boolean | undefined;

  /**
   * Detect whether the configured Codex executable exists and runs by invoking
   * `<codex> --version`. Cached for the process lifetime.
   */
  async isAvailable(): Promise<boolean> {
    if (this.availabilityCache !== undefined) return this.availabilityCache;
    try {
      const { code } = await this.spawnCodex(["--version"], undefined, 15_000);
      this.availabilityCache = code === 0;
    } catch (err) {
      logger.debug("Codex CLI not available", {
        path: config.codexCliPath,
        error: err instanceof Error ? err.message : String(err),
      });
      this.availabilityCache = false;
    }
    return this.availabilityCache;
  }

  /**
   * Run a single completion through `codex exec`. The system prompt (if any) is
   * prepended to the user prompt because the CLI takes a single instruction
   * stream; the combined text is piped over stdin.
   */
  async complete(args: CompleteArgs): Promise<CompletionResult> {
    const started = Date.now();
    const prompt =
      args.system && args.system.trim() !== ""
        ? `${args.system}\n\n---\n\n${args.prompt}`
        : args.prompt;

    const timeoutMs = args.timeoutMs ?? config.requestTimeoutMs;
    const sandbox = args.sandbox ?? config.codexSandbox;
    const cwd = args.cwd ?? config.workspaceRoot;

    // Temp file to receive the agent's final message (deterministic output).
    const dir = await mkdtemp(path.join(tmpdir(), "codex-bridge-"));
    const outFile = path.join(dir, "last-message.txt");

    // Forward an explicit model + reasoning effort when configured. Without
    // this, the CLI backend silently used whatever `~/.codex/config.toml`
    // specified and `OPENAI_MODEL`/`CODEX_CLI_MODEL` had no effect at all.
    // Per-call model/effort (chosen by the intelligent router for token economy)
    // win over the globally configured defaults.
    const model = args.model ?? config.codexCliModel;
    const effort = args.reasoningEffort ?? config.codexReasoningEffort;
    const modelFlags = model ? ["--model", model] : [];
    const effortFlags = effort
      ? ["-c", `model_reasoning_effort=${effort}`]
      : [];

    const cliArgs = [
      "exec",
      ...BASE_EXEC_FLAGS,
      ...sandboxFlags(sandbox),
      ...modelFlags,
      ...effortFlags,
      "--cd",
      cwd,
      "--output-last-message",
      outFile,
      ...config.codexCliExtraArgs,
      "-", // read the prompt from stdin
    ];

    logger.debug("Codex CLI request", {
      path: config.codexCliPath,
      sandbox,
      cwd,
      argCount: cliArgs.length,
      timeoutMs,
    });

    try {
      const { stdout, stderr, code } = await this.spawnCodex(
        cliArgs,
        prompt,
        timeoutMs,
        cwd,
      );

      if (code !== 0) {
        const raw = stderr.trim() || stdout.trim() || "(no output)";
        // Surface provider usage/rate-limit refusals as a normalized,
        // RATE_LIMIT-tagged message so the orchestrator can fail over to another
        // backend deterministically instead of parsing a raw error dump.
        const limit = detectUsageLimit(raw);
        throw new BackendError(
          limit ?? `codex exec exited with code ${code}: ${raw}`,
        );
      }

      // Prefer the clean captured message; fall back to stdout if empty.
      let text = "";
      try {
        text = (await readFile(outFile, "utf8")).trim();
      } catch {
        /* file may not exist if codex errored before writing */
      }
      if (text === "") text = stdout.trim();

      const durationMs = Date.now() - started;
      logger.debug("Codex CLI response", {
        durationMs,
        outputChars: text.length,
      });

      return {
        text,
        backend: this.name,
        model: model
          ? `codex-cli (${model})`
          : "codex-cli (chatgpt auth)",
        durationMs,
      };
    } finally {
      // Best-effort cleanup of the temp directory.
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Spawn the Codex executable with the given args, optionally piping
   * `stdin`, enforce a timeout, and collect stdout/stderr.
   *
   * Arguments are passed as an array (no shell) on POSIX. On Windows we must
   * use a shell so the `codex.cmd`/`codex.ps1` npm shim resolves; there we
   * quote any path argument that contains whitespace. The prompt itself is
   * never an argument — it travels over stdin — so it cannot affect quoting.
   */
  private spawnCodex(
    cliArgs: string[],
    stdin: string | undefined,
    timeoutMs: number,
    cwd: string = config.workspaceRoot,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
      const useShell = IS_WINDOWS;
      const finalArgs = useShell ? cliArgs.map(quoteIfNeeded) : cliArgs;

      const child = spawn(config.codexCliPath, finalArgs, {
        cwd,
        shell: useShell,
        env: process.env,
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGKILL");
        reject(
          new BackendError(
            `Codex CLI timed out after ${timeoutMs}ms. For long agentic tasks ` +
              `(implement_task / generate_patch / run_task) raise AGENT_TIMEOUT_MS; ` +
              `for quick Q&A or review calls raise REQUEST_TIMEOUT_MS. The MCP ` +
              `client may also impose its own tool-call timeout.`,
          ),
        );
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
            `Failed to launch Codex CLI "${config.codexCliPath}": ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? -1 });
      });

      // Deliver the prompt over stdin and close it so codex stops reading.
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
 * Detect a provider usage / rate-limit refusal in Codex output and normalize it
 * to a `RATE_LIMIT:`-prefixed message (with the retry time when present). Returns
 * null when the text is not a rate-limit error. The prefix lets the orchestrator
 * recognise the condition and fail over to another backend without parsing a raw
 * error dump.
 */
export function detectUsageLimit(text: string): string | null {
  if (
    !/(usage limit|rate limit|quota|too many requests|\b429\b)/i.test(text)
  ) {
    return null;
  }
  const m = text.match(/try again at\s+([0-9:.\sapm]+)/i);
  const when = m && m[1] ? ` Retry after ${m[1].trim()}.` : "";
  return (
    `RATE_LIMIT: Codex backend usage limit reached.${when} ` +
    `Fail over to another backend (e.g. agy) or wait before retrying.`
  );
}
