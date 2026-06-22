/**
 * CodexProvider — backend selection + automatic fallback.
 *
 * This is the single entry point the tool layer uses to talk to Codex. It
 * honours the `BACKEND` configuration:
 *
 *   - openai : always use the OpenAI Responses API
 *   - cli    : always use the Codex CLI
 *   - auto   : prefer OpenAI when a key is present, otherwise the CLI; and if
 *              the OpenAI call fails at runtime, transparently fall back to the
 *              CLI when it is available.
 *
 * Depending on the `CodexBackend` abstraction keeps tools ignorant of which
 * concrete backend served a request (Open/Closed + Dependency Inversion).
 */

import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { NoBackendError, BackendError, toMessage } from "../utils/errors.js";
import { OpenAIService } from "./openaiService.js";
import { ClaudeCliService } from "./claudeCliService.js";
import { applyEconomy } from "./economy.js";
import type { CompleteArgs, CompletionResult } from "../types/index.js";

export class CodexProvider {
  private readonly openai: OpenAIService;
  private readonly cli: ClaudeCliService;

  constructor(openai = new OpenAIService(), cli = new ClaudeCliService()) {
    this.openai = openai;
    this.cli = cli;
  }

  /**
   * Run a completion using the configured backend strategy, with auto-fallback
   * in `auto` mode.
   */
  async complete(rawArgs: CompleteArgs): Promise<CompletionResult> {
    // Token economy: pick a tiered model for this call unless the caller pinned one.
    const args = applyEconomy(rawArgs);
    switch (config.backend) {
      case "openai":
        return this.requireBackend(this.openai, args);
      case "cli":
        return this.requireBackend(this.cli, args);
      case "auto":
      default:
        return this.completeAuto(args);
    }
  }

  /** Use a specific backend, asserting it is available first. */
  private async requireBackend(
    backend: OpenAIService | ClaudeCliService,
    args: CompleteArgs,
  ): Promise<CompletionResult> {
    if (!(await backend.isAvailable())) {
      throw new NoBackendError(
        `Configured backend "${backend.name}" is not available. ` +
          `Check that the Claude CLI is installed and on PATH (CLAUDE_CLI_PATH).`,
      );
    }
    return backend.complete(args);
  }

  /**
   * Auto strategy: prefer OpenAI, fall back to the Codex CLI on unavailability
   * or runtime failure.
   */
  private async completeAuto(args: CompleteArgs): Promise<CompletionResult> {
    const openaiReady = await this.openai.isAvailable();

    if (openaiReady) {
      try {
        return await this.openai.complete(args);
      } catch (err) {
        logger.warn("OpenAI backend failed; attempting Claude CLI fallback", {
          error: toMessage(err),
        });
        if (await this.cli.isAvailable()) {
          return this.cli.complete(args);
        }
        // No fallback available — surface the original failure.
        throw err instanceof BackendError
          ? err
          : new BackendError(toMessage(err));
      }
    }

    if (await this.cli.isAvailable()) {
      logger.info("Using Claude CLI backend (no OpenAI key configured).");
      return this.cli.complete(args);
    }

    throw new NoBackendError(
      "No backend available: install the Claude CLI (CLAUDE_CLI_PATH) or set OPENAI_API_KEY.",
    );
  }

  /**
   * Report which backends are currently usable. Used at startup for an
   * informative log line and by diagnostics.
   */
  async status(): Promise<{ openai: boolean; cli: boolean; mode: string }> {
    const [openai, cli] = await Promise.all([
      this.openai.isAvailable(),
      this.cli.isAvailable(),
    ]);
    return { openai, cli, mode: config.backend };
  }
}

/** Shared singleton used by all tools. */
export const codexProvider = new CodexProvider();
