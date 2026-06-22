/**
 * AgentRouter — the heart of the unified `bridge` MCP.
 *
 * The `bridge` server is installed on EVERY agent (Claude, Codex, Agy) and lets
 * the host agent delegate work to any OTHER agent. This router owns one backend
 * per target agent and dispatches a completion to the requested one:
 *
 *   claude → ClaudeCliService  (`claude -p`)
 *   codex  → CodexCliService   (`codex exec`)
 *   agy    → AgyCliService     (`agy -p`, reply scraped from its SQLite store)
 *
 * Which targets are reachable from a given host is controlled by
 * `BRIDGE_TARGETS` (e.g. on Claude: "codex,agy"; on Codex: "claude,agy"). A
 * target's CLI simply being absent also makes it unavailable. Tools depend only
 * on this router (Dependency Inversion), never on a concrete backend.
 */

import { config } from "../config/env.js";
import { logger } from "../utils/logger.js";
import { NoBackendError, toMessage } from "../utils/errors.js";
import { ClaudeCliService } from "./claudeCliService.js";
import { CodexCliService } from "./codexCliService.js";
import { AgyCliService } from "./agyCliService.js";
import { planRoute } from "./routingPolicy.js";
import type { RoutingInput, RoutingPlan } from "./routingPolicy.js";
import type { AgentTarget } from "../config/env.js";
import type {
  CodexBackend,
  CompleteArgs,
  CompletionResult,
} from "../types/index.js";

/** A completion plus the routing decision that produced it (for tool metadata). */
export interface RoutedResult extends CompletionResult {
  /** Agent that ultimately served the request. */
  routedTo: AgentTarget;
  /** The economy tier the router classified the task into. */
  tier: RoutingPlan["tier"];
  /** Human-readable explanation of the routing decision + any failovers. */
  routing: string;
}

/** True when an error is a normalized provider rate-limit (worth failing over). */
function isRateLimit(err: unknown): boolean {
  return /^RATE_LIMIT:/i.test(toMessage(err));
}

export class AgentRouter {
  private readonly backends: Record<AgentTarget, CodexBackend>;

  constructor() {
    this.backends = {
      claude: new ClaudeCliService(),
      codex: new CodexCliService(),
      agy: new AgyCliService(),
    };
  }

  /** True when `target` is enabled for this host via BRIDGE_TARGETS. */
  isAllowed(target: AgentTarget): boolean {
    return config.bridgeTargets.includes(target);
  }

  /** Agents this host is configured to route to. */
  allowedTargets(): AgentTarget[] {
    return [...config.bridgeTargets];
  }

  /** True when `target` is both allowed and its CLI is runnable. */
  async isReady(target: AgentTarget): Promise<boolean> {
    return this.isAllowed(target) && this.backends[target].isAvailable();
  }

  /** Route a completion to the requested agent, asserting it is usable first. */
  async complete(
    target: AgentTarget,
    args: CompleteArgs,
  ): Promise<CompletionResult> {
    if (!this.isAllowed(target)) {
      throw new NoBackendError(
        `Target "${target}" is not enabled on this host ` +
          `(BRIDGE_TARGETS=${config.bridgeTargets.join(",") || "none"}).`,
      );
    }
    const backend = this.backends[target];
    if (!(await backend.isAvailable())) {
      throw new NoBackendError(
        `Target agent "${target}" CLI is not available on this host.`,
      );
    }
    logger.debug("Routing to agent", { target, sandbox: args.sandbox });
    return backend.complete(args);
  }

  /**
   * Intelligent auto-route: classify the task, pick the cheapest capable agent +
   * model + reasoning effort, and execute — failing over to the next reachable
   * agent on a rate-limit. This is the token/performance economy entry point;
   * tools pass `target:"auto"` to opt in.
   *
   * `extras` carries the call payload (prompt/system/sandbox/timeout/cwd). The
   * router injects the per-call `model`/`reasoningEffort` it selected, so callers
   * never hard-code a model. Returns the completion plus the routing decision.
   */
  async route(
    input: RoutingInput,
    extras: Omit<CompleteArgs, "model" | "reasoningEffort">,
  ): Promise<RoutedResult> {
    const reachable: AgentTarget[] = [];
    for (const t of this.allowedTargets()) {
      if (await this.backends[t].isAvailable()) reachable.push(t);
    }
    if (reachable.length === 0) {
      throw new NoBackendError(
        `No reachable agent to auto-route to ` +
          `(BRIDGE_TARGETS=${config.bridgeTargets.join(",") || "none"}; none have a runnable CLI).`,
      );
    }

    const plan = planRoute(input, reachable);
    logger.debug("Auto-route plan", { rationale: plan.rationale });

    const failovers: string[] = [];
    for (const target of plan.preferredOrder) {
      try {
        const result = await this.backends[target].complete({
          ...extras,
          model: plan.modelFor(target),
          reasoningEffort: plan.reasoningEffort,
        });
        const note =
          failovers.length > 0
            ? ` (failed over from ${failovers.join(" → ")})`
            : "";
        return {
          ...result,
          routedTo: target,
          tier: plan.tier,
          routing: `${plan.rationale}; served by ${target}${note}`,
        };
      } catch (err) {
        if (isRateLimit(err) && target !== plan.preferredOrder.at(-1)) {
          logger.warn("Auto-route failover", {
            from: target,
            reason: toMessage(err),
          });
          failovers.push(target);
          continue;
        }
        throw err;
      }
    }
    // Unreachable: loop either returns or throws on the last target.
    throw new NoBackendError("Auto-route exhausted all reachable agents.");
  }

  /** Availability map across all three agents (for startup diagnostics). */
  async status(): Promise<Record<AgentTarget, boolean>> {
    const targets: AgentTarget[] = ["claude", "codex", "agy"];
    const entries = await Promise.all(
      targets.map(
        async (t) => [t, await this.isReady(t)] as const,
      ),
    );
    return Object.fromEntries(entries) as Record<AgentTarget, boolean>;
  }
}

/** Shared singleton used by all bridge tools. */
export const agentRouter = new AgentRouter();
