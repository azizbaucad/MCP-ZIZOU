/**
 * agy CLI backend.
 *
 * Drives the Antigravity `agy` executable in non-interactive print mode
 * (`agy -p "<prompt>"`) using the user's existing account login (Google OAuth in
 * ~/.gemini) — NO API key required.
 *
 * Two agy-specific quirks shape this design:
 *  1. agy does NOT print the reply to stdout and has no `--output-last-message`.
 *     The reply is captured from agy's SQLite conversation store afterwards (see
 *     agyConversationReader).
 *  2. `agy.exe` is a real native binary (not an npm `.cmd` shim), so it can be
 *     spawned directly with an args array — no shell, no quoting hazards, and we
 *     avoid cmd.exe's ~8 KB command-line limit (only CreateProcess's ~32 KB
 *     applies). Very large prompts are spilled to a temp instruction file that
 *     agy is told to read.
 */

import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { BackendError } from "../utils/errors.js";
import { captureAgyReply } from "./agyConversationReader.js";
import type {
  AgyBackend,
  AgySandbox,
  CompleteArgs,
  CompletionResult,
} from "../types/index.js";

/** Map a sandbox level to the corresponding agy permission flags. */
function sandboxFlags(level: AgySandbox): string[] {
  switch (level) {
    case "read-only":
      // Terminal restrictions on; agy must not write or run commands.
      return ["--sandbox"];
    case "workspace-write":
    case "danger-full-access":
      // Auto-approve tool permissions so agy can act as a coding agent.
      return ["--dangerously-skip-permissions"];
  }
}

/**
 * If a prompt is too large to pass safely as a single command-line argument,
 * spill it to a temp file and replace it with a short instruction telling agy to
 * read that file. ~24 KB stays well under the CreateProcess limit.
 */
const MAX_INLINE_PROMPT_CHARS = 24_000;

export class AgyCliService implements AgyBackend {
  readonly name = "agy-cli" as const;
  private availabilityCache: boolean | undefined;

  /** Detect whether the configured agy executable exists and runs. */
  async isAvailable(): Promise<boolean> {
    if (this.availabilityCache !== undefined) return this.availabilityCache;
    try {
      const { code } = await this.spawnAgy(["--version"], 15_000);
      this.availabilityCache = code === 0;
    } catch (err) {
      logger.debug("agy CLI not available", {
        path: config.agyCliPath,
        error: err instanceof Error ? err.message : String(err),
      });
      this.availabilityCache = false;
    }
    return this.availabilityCache;
  }

  /** Run a single completion through `agy -p` and capture the reply. */
  async complete(args: CompleteArgs): Promise<CompletionResult> {
    const started = Date.now();
    const combined =
      args.system && args.system.trim() !== ""
        ? `${args.system}\n\n---\n\n${args.prompt}`
        : args.prompt;

    const timeoutMs = args.timeoutMs ?? config.requestTimeoutMs;
    const sandbox = args.sandbox ?? config.agySandbox;
    const cwd = args.cwd ?? config.workspaceRoot;

    // Spill oversized prompts to a temp file agy is told to read.
    let tempDir: string | undefined;
    let promptArg = combined;
    if (combined.length > MAX_INLINE_PROMPT_CHARS) {
      tempDir = await mkdtemp(path.join(tmpdir(), "agy-bridge-"));
      const file = path.join(tempDir, "instructions.md");
      await writeFile(file, combined, "utf8");
      promptArg =
        `Read the file at "${file}" and follow its instructions exactly. ` +
        `Produce only the requested output as your final message.`;
    }

    // agy expects a whole-second print timeout; give the CLI a little less than
    // our hard kill so it can flush the conversation DB first.
    const printTimeoutSec = Math.max(30, Math.floor(timeoutMs / 1000) - 5);

    // Per-call model (router-chosen for token economy) wins over the configured default.
    const model = args.model ?? config.agyModel;
    const cliArgs = [
      "-p",
      promptArg,
      "--add-dir",
      cwd,
      ...sandboxFlags(sandbox),
      "--print-timeout",
      `${printTimeoutSec}s`,
      ...(model ? ["--model", model] : []),
      ...config.agyCliExtraArgs,
    ];

    logger.debug("agy CLI request", {
      path: config.agyCliPath,
      sandbox,
      cwd,
      promptChars: combined.length,
      spilledToFile: Boolean(tempDir),
      printTimeoutSec,
    });

    try {
      const { code, stderr, timedOut } = await this.spawnAgy(
        cliArgs,
        timeoutMs,
        cwd,
      );
      // A non-zero exit that is NOT a timeout is a genuine failure. A timeout is
      // treated as a soft outcome: agy likely finished its file edits, so we
      // fall through, scrape whatever reply exists, and let implement_task's
      // workspace diff be the ground truth.
      if (code !== 0 && !timedOut) {
        throw new BackendError(
          `agy exited with code ${code}: ${stderr.trim() || "(no output)"}`,
        );
      }

      // agy wrote the reply to its conversation DB; scrape it (best-effort on a
      // timeout, where the final message may not have been flushed).
      const captureDeadline = Date.now() + config.captureGraceMs + 4_000;
      let text = await captureAgyReply(started, combined, captureDeadline).catch(
        () => "",
      );

      if (timedOut) {
        text =
          (text ? `${text}\n\n` : "") +
          `⚠ agy reached the ${timeoutMs}ms timeout before returning. It usually ` +
          `finishes writing files first — treat the workspace diff / changedFiles ` +
          `as the source of truth and verify the result rather than assuming failure.`;
      }

      const durationMs = Date.now() - started;
      logger.debug("agy CLI response", {
        durationMs,
        outputChars: text.length,
        timedOut: Boolean(timedOut),
      });

      return {
        text,
        backend: this.name,
        model: model ?? "agy (antigravity account)",
        durationMs,
      };
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Spawn the agy executable with an args array (no shell). The reply is never
   * read from stdout (agy doesn't emit it), so we only collect stderr for error
   * diagnostics and enforce a hard timeout.
   */
  private spawnAgy(
    cliArgs: string[],
    timeoutMs: number,
    cwd: string = config.workspaceRoot,
  ): Promise<{
    stdout: string;
    stderr: string;
    code: number;
    timedOut?: boolean;
  }> {
    return new Promise((resolve, reject) => {
      const child = spawn(config.agyCliPath, cliArgs, {
        cwd,
        shell: false,
        env: process.env,
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let settled = false;

      // On timeout, agy is a coding agent that has very often ALREADY written
      // its file edits to disk — it just hasn't returned control / flushed its
      // final message. Rejecting here masked completed work as a hard failure.
      // Instead we kill the process and RESOLVE with a `timedOut` flag so the
      // caller can still scrape any reply and report the real workspace diff.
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
            `Failed to launch agy CLI "${config.agyCliPath}": ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? -1 });
      });

      // No prompt over stdin — agy print mode takes it as an argument.
      child.stdin.end();
    });
  }
}
