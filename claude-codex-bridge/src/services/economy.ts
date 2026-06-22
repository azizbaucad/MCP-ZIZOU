/**
 * economy — per-call token/performance economy for the Codex backend.
 *
 * Single-target bridge (Claude → Codex), so there is no agent to choose; the
 * lever is the *tier* of the call. `applyEconomy` classifies a request by its
 * sandbox + prompt (no per-tool wiring needed — read-only analysis is light,
 * workspace-write implementation is heavy, complex keywords/size bump it up) and
 * fills in `reasoningEffort` (fewer reasoning tokens for light work) and a
 * tiered `model` when one is configured. Explicit per-call overrides always win,
 * and when nothing is configured the behaviour is unchanged (model falls back to
 * the single configured model; effort tiers only ever lower/raise relative to
 * the configured default).
 */

import { config } from "../config/env.js";
import type { CompleteArgs, ReasoningEffort } from "../types/index.js";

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
  if (write) return "heavy"; // a real mutation — give it full reasoning budget
  if (HEAVY_SIGNALS.test(text) || text.length > 12_000) return "standard";
  if (LIGHT_SIGNALS.test(text) || text.length < 2_000) return "light";
  return "standard";
}

/** Resolve the effort for a tier (light spends fewer reasoning tokens). */
function effortFor(tier: Tier): ReasoningEffort | undefined {
  if (tier === "light") return "low";
  if (tier === "heavy") return "high";
  return config.codexReasoningEffort; // standard = configured baseline
}

/** Resolve the Codex model for a tier, falling back to the single configured model. */
function modelFor(tier: Tier): string | undefined {
  if (tier === "light") return config.codexModelLight ?? config.codexCliModel;
  if (tier === "heavy") return config.codexModelHeavy ?? config.codexCliModel;
  return config.codexCliModel;
}

/**
 * Fill in `model`/`reasoningEffort` for token economy when the caller did not
 * pin them. Returns a new args object; never mutates the input.
 */
export function applyEconomy(args: CompleteArgs): CompleteArgs {
  if (args.model !== undefined && args.reasoningEffort !== undefined) {
    return args; // fully pinned by the caller
  }
  const tier = classifyTier(args);
  return {
    ...args,
    reasoningEffort: args.reasoningEffort ?? effortFor(tier),
    model: args.model ?? modelFor(tier),
  };
}
