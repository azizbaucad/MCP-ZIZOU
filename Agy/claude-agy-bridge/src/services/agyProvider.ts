/**
 * AgyProvider — the single entry point the tool layer uses to talk to agy.
 *
 * The bridge has exactly one backend: the Antigravity `agy` CLI driven through
 * the user's account login. Keeping this thin provider (rather than calling the
 * CLI service directly) preserves the Dependency-Inversion seam from the codex
 * bridge — tools depend on `agyProvider`, not on a concrete service — so a
 * second backend (e.g. a future agy HTTP API) can be slotted in later without
 * touching any tool.
 */

import { logger } from "../utils/logger.js";
import { NoBackendError } from "../utils/errors.js";
import { AgyCliService } from "./agyCliService.js";
import { applyEconomy } from "./economy.js";
import type { CompleteArgs, CompletionResult } from "../types/index.js";

export class AgyProvider {
  private readonly cli: AgyCliService;

  constructor(cli = new AgyCliService()) {
    this.cli = cli;
  }

  /** Run a completion, asserting the agy CLI is available first. */
  async complete(rawArgs: CompleteArgs): Promise<CompletionResult> {
    if (!(await this.cli.isAvailable())) {
      throw new NoBackendError(
        "agy CLI is not available. Ensure the Antigravity CLI is installed " +
          "(AGY_CLI_PATH) and that you are logged in to an Antigravity account.",
      );
    }
    // Token economy: pick a tiered model for this call unless the caller pinned one.
    return this.cli.complete(applyEconomy(rawArgs));
  }

  /** Report whether the agy backend is currently usable. */
  async status(): Promise<{ cli: boolean; mode: string }> {
    const cli = await this.cli.isAvailable();
    logger.debug("agy provider status", { cli });
    return { cli, mode: "agy-cli" };
  }
}

/** Shared singleton used by all tools. */
export const agyProvider = new AgyProvider();
