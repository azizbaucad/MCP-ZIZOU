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
import { CodexCliService } from "./codexCliService.js";
import { applyEconomy } from "./economy.js";
import type { CompleteArgs, CompletionResult } from "../types/index.js";

export class CodexProvider {
  private readonly openai: OpenAIService;
  private readonly cli: CodexCliService;

  constructor(openai = new OpenAIService(), cli = new CodexCliService()) {
    this.openai = openai;
    this.cli = cli;
  }

  /**
   * Run a completion using the configured backend strategy, with auto-fallback
   * in `auto` mode.
   */
  async complete(rawArgs: CompleteArgs): Promise<CompletionResult> {
    // Token/perf economy: pick the cheapest capable model + reasoning effort for
    // this call's tier unless the caller pinned them explicitly.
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
    backend: OpenAIService | CodexCliService,
    args: CompleteArgs,
  ): Promise<CompletionResult> {
    if (!(await backend.isAvailable())) {
      throw new NoBackendError(
        `Configured backend "${backend.name}" is not available. ` +
          `Check OPENAI_API_KEY or that the codex CLI is installed.`,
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
        logger.warn("OpenAI backend failed; attempting Codex CLI fallback", {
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
      logger.info("Using Codex CLI backend (no OpenAI key configured).");
      return this.cli.complete(args);
    }

    throw new NoBackendError(
      "No backend available: set OPENAI_API_KEY or install the codex CLI.",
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
