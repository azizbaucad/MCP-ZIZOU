/**
 * economy — per-call token/performance economy for the Claude backend.
 *
 * Reverse bridge (Codex → Claude). The Claude CLI has no reasoning-effort knob,
 * so the lever is a tiered *model*: `applyEconomy` classifies a request by its
 * sandbox + prompt (read-only analysis is light, workspace-write implementation
 * is heavy, complex keywords/size bump it up) and selects `CLAUDE_MODEL_LIGHT` /
 * `CLAUDE_MODEL_HEAVY` when configured. Explicit per-call overrides always win,
 * and when no tier models are configured the behaviour is unchanged (falls back
 * to the single `CLAUDE_MODEL`).
 */

import { config } from "../config/env.js";
import type { CompleteArgs } from "../types/index.js";

type Tier = "light" | "standard" | "heavy";

const HEAVY_SIGNALS =
  /\b(refactor|migrat|architect|redesign|rewrite|debug|root[- ]?cause|optimi[sz]e|concurren|race condition|deadlock|security|vulnerab|performance|algorithm|implement|build (?:a|the)|design (?:a|the)|end[- ]to[- ]end)\b/i;
const LIGHT_SIGNALS =
  /\b(typo|rename|format|lint|comment|docstring|what is|what's|explain briefly|tl;?dr|one[- ]liner|quick|simple|trivial|spelling|grammar)\b/i;

/** Classify a call into an economy tier from its sandbox + prompt content. */
export function classifyTier(args: CompleteArgs): Tier {
  const text = `${args.system ?? ""}\n${args.prompt}`;
  const write =
    args.sandbox === "workspace-write" || args.sandbox === "danger-full-access";
  if (write) return "heavy";
  if (HEAVY_SIGNALS.test(text) || text.length > 12_000) return "standard";
  if (LIGHT_SIGNALS.test(text) || text.length < 2_000) return "light";
  return "standard";
}

/** Resolve the Claude model for a tier, falling back to the single configured model. */
function modelFor(tier: Tier): string | undefined {
  if (tier === "light") return config.claudeModelLight ?? config.claudeModel;
  if (tier === "heavy") return config.claudeModelHeavy ?? config.claudeModel;
  return config.claudeModel;
}

/** Fill in a tiered `model` for token economy when the caller did not pin one. */
export function applyEconomy(args: CompleteArgs): CompleteArgs {
  if (args.model !== undefined) return args;
  return { ...args, model: modelFor(classifyTier(args)) };
}
