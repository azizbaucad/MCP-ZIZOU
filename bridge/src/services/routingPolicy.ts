/**
 * routingPolicy — the "right MCP at the right model for the demand" brain.
 *
 * Pure, dependency-light classifier (it reads only the immutable `config`). Given
 * the *kind* of tool being run and the actual prompt, it derives a **task tier**
 * (light / standard / heavy) and from that a concrete plan:
 *
 *   - reasoningEffort : fewer reasoning tokens for light work, more for heavy.
 *   - modelFor(agent) : the cheapest capable model for that agent at this tier,
 *                       falling back to the agent's single configured model.
 *   - preferredOrder  : agent try-order (cheapest-capable first for light tasks,
 *                       strongest-coding-agent first for heavy ones), already
 *                       intersected with what this host may reach (BRIDGE_TARGETS).
 *
 * The AgentRouter consumes a plan to pick a backend and pass per-call overrides,
 * so a one-line "what is X?" no longer burns a max-effort frontier model, and a
 * real refactor is no longer starved of reasoning budget. This is the token /
 * performance economy lever the whole mesh shares.
 */

import { config } from "../config/env.js";
import type { AgentTarget } from "../config/env.js";
import type { CodexSandbox, ReasoningEffort } from "../types/index.js";

/** Coarse task families, aligned with the bridge's tool surface. */
export type TaskKind =
  | "qa" // ask_agent: open question / explanation
  | "review" // review_code / focused reviews / compare
  | "implement" // delegate_task / implement: writes code
  | "patch" // generate_patch: produce a diff
  | "task" // run_agent_task: open-ended, read-only report
  | "browser"; // live visual test

/** Economy tiers, cheapest first. */
export type TaskTier = "light" | "standard" | "heavy";

export interface RoutingInput {
  kind: TaskKind;
  prompt: string;
  /** Combined system text, if any — counts toward the size signal. */
  system?: string;
  /** Sandbox the tool will use; write access implies real (heavier) work. */
  sandbox?: CodexSandbox;
}

export interface RoutingPlan {
  tier: TaskTier;
  reasoningEffort: ReasoningEffort;
  /** Agent try-order, already filtered to reachable targets. */
  preferredOrder: AgentTarget[];
  /** Human-readable explanation (surfaced in tool metadata / logs). */
  rationale: string;
  /** Resolve the model to use for a given agent at this tier (may be undefined). */
  modelFor(agent: AgentTarget): string | undefined;
}

/** Effort per tier — the always-available economy knob (works on Codex today). */
const EFFORT_BY_TIER: Record<TaskTier, ReasoningEffort> = {
  light: "low",
  standard: "medium",
  heavy: "high",
};

/** Base tier implied by the tool kind, before prompt-content adjustments. */
const BASE_TIER_BY_KIND: Record<TaskKind, TaskTier> = {
  qa: "light",
  review: "standard",
  task: "standard",
  browser: "standard",
  patch: "heavy",
  implement: "heavy",
};

/** Signals that a task is genuinely complex → bump tier up. */
const HEAVY_SIGNALS =
  /\b(refactor|migrat|architect|redesign|rewrite|debug|root[- ]?cause|optimi[sz]e|concurren|race condition|deadlock|security|vulnerab|performance|algorithm|implement|build (?:a|the)|design (?:a|the)|end[- ]to[- ]end)\b/i;

/** Signals that a task is trivial → bump tier down. */
const LIGHT_SIGNALS =
  /\b(typo|rename|format|lint|comment|docstring|what is|what's|explain briefly|tl;?dr|one[- ]liner|quick|simple|trivial|spelling|grammar)\b/i;

const TIER_ORDER: TaskTier[] = ["light", "standard", "heavy"];

function bump(tier: TaskTier, by: number): TaskTier {
  const i = TIER_ORDER.indexOf(tier);
  const next = Math.min(TIER_ORDER.length - 1, Math.max(0, i + by));
  return TIER_ORDER[next] ?? tier;
}

/** Per-agent, per-tier model resolution with graceful fallback. */
function modelFor(agent: AgentTarget, tier: TaskTier): string | undefined {
  if (agent === "codex") {
    if (tier === "light") return config.codexModelLight ?? config.codexCliModel;
    if (tier === "heavy") return config.codexModelHeavy ?? config.codexCliModel;
    return config.codexCliModel;
  }
  if (agent === "claude") {
    if (tier === "light") return config.claudeModelLight ?? config.claudeModel;
    if (tier === "heavy") return config.claudeModelHeavy ?? config.claudeModel;
    return config.claudeModel;
  }
  // agy
  if (tier === "light") return config.agyModelLight ?? config.agyModel;
  if (tier === "heavy") return config.agyModelHeavy ?? config.agyModel;
  return config.agyModel;
}

/**
 * Build the agent try-order for a tier. Light/standard work follows the
 * configured cheapest-first order; heavy work reverses it toward the strongest
 * coding agent. The result is intersected with `reachable` so we never propose
 * an agent this host can't talk to.
 */
function preferredOrder(
  tier: TaskTier,
  reachable: AgentTarget[],
): AgentTarget[] {
  const base = [...config.bridgeAutoOrder];
  const ordered = tier === "heavy" ? [...base].reverse() : base;
  // Keep only reachable targets, then append any reachable target the order
  // omitted (so a host with an unusual BRIDGE_TARGETS still routes somewhere).
  const filtered = ordered.filter((a) => reachable.includes(a));
  for (const a of reachable) if (!filtered.includes(a)) filtered.push(a);
  return filtered;
}

/**
 * Classify a request into a concrete routing plan.
 *
 * @param input      the task kind + prompt + sandbox.
 * @param reachable  agents this host can actually reach right now (router-supplied).
 */
export function planRoute(
  input: RoutingInput,
  reachable: AgentTarget[],
): RoutingPlan {
  const text = `${input.system ?? ""}\n${input.prompt}`;
  const size = text.length;

  let tier: TaskTier = BASE_TIER_BY_KIND[input.kind] ?? "standard";
  const reasons: string[] = [`kind=${input.kind}→${tier}`];

  // Size signal: very large prompts mean more to reason over.
  if (size > 12_000) {
    tier = bump(tier, 1);
    reasons.push("large prompt(+1)");
  } else if (size < 320 && input.kind === "qa") {
    tier = "light";
    reasons.push("short Q&A→light");
  }

  // Content signals.
  if (HEAVY_SIGNALS.test(text)) {
    tier = bump(tier, 1);
    reasons.push("complex keywords(+1)");
  } else if (LIGHT_SIGNALS.test(text)) {
    // Trivial work (typo/rename/lint/format…) is cheap even when it writes — the
    // write-sandbox guard below still floors mutations at "standard", so this
    // can't under-power a real implementation.
    tier = bump(tier, -1);
    reasons.push("trivial keywords(-1)");
  }

  // Write access implies real work — never route a mutation as "light".
  if (
    (input.sandbox === "workspace-write" ||
      input.sandbox === "danger-full-access") &&
    tier === "light"
  ) {
    tier = "standard";
    reasons.push("write sandbox→standard");
  }

  const order = preferredOrder(tier, reachable);
  const effort: ReasoningEffort = EFFORT_BY_TIER[tier] ?? "medium";

  return {
    tier,
    reasoningEffort: effort,
    preferredOrder: order,
    rationale: `${reasons.join(", ")} ⇒ tier=${tier}, effort=${effort}, order=[${order.join(",")}]`,
    modelFor: (agent: AgentTarget) => modelFor(agent, tier),
  };
}
