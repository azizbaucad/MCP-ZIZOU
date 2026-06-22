/**
 * Quota alerting — stateful threshold tracker.
 *
 * The orchestrating agent feeds in the CURRENT usage percentages it can read
 * for a given agent's quotas (e.g. AGY's "5-hour limit" → hourly, "weekly
 * limit" → weekly). This service compares them against incremental thresholds
 * (default: every 20% hourly, every 3% weekly) and reports when a NEW threshold
 * has been crossed beyond what was already acknowledged. Acknowledged levels are
 * persisted in a container file so re-alerts only fire at the NEXT multiple
 * (20% → 40% → 60% …; 3% → 6% → 9% …), exactly as requested.
 */

import fs from "node:fs";
import path from "node:path";
import { config } from "../config/env.js";

interface AgentAck {
  hourlyAckPct: number;
  weeklyAckPct: number;
}
interface QuotaContainer {
  agents: Record<string, AgentAck>;
  lastDecision?: {
    agent: string;
    decision: "continue" | "stop";
    hourlyPct: number;
    weeklyPct: number;
    at: string;
  };
  updatedAt: string;
}

function containerPath(): string {
  return path.join(config.workspaceRoot, ".bridge", "quota.json");
}

function load(): QuotaContainer {
  try {
    return JSON.parse(fs.readFileSync(containerPath(), "utf8")) as QuotaContainer;
  } catch {
    return { agents: {}, updatedAt: new Date().toISOString() };
  }
}

function save(c: QuotaContainer): void {
  const file = containerPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(c, null, 2), "utf8");
}

/** The highest `step` multiple `pct` has reached that exceeds `ack`, else null. */
function newlyCrossed(pct: number, ack: number, step: number): number | null {
  if (step <= 0) return null;
  const reached = Math.floor(pct / step) * step;
  return reached > ack ? reached : null;
}

export interface QuotaCheck {
  agent: string;
  hourlyPct: number;
  weeklyPct: number;
  hourlyStep: number;
  weeklyStep: number;
  ackHourlyPct: number;
  ackWeeklyPct: number;
  newHourlyThreshold: number | null;
  newWeeklyThreshold: number | null;
  alert: boolean;
  message: string;
}

/** Check current usage against thresholds without mutating the container. */
export function checkQuota(
  agent: string,
  hourlyPct: number,
  weeklyPct: number,
): QuotaCheck {
  const c = load();
  const a = c.agents[agent] ?? { hourlyAckPct: 0, weeklyAckPct: 0 };
  const hourlyStep = config.bridgeHourlyAlertPct;
  const weeklyStep = config.bridgeWeeklyAlertPct;
  const newHourly = newlyCrossed(hourlyPct, a.hourlyAckPct, hourlyStep);
  const newWeekly = newlyCrossed(weeklyPct, a.weeklyAckPct, weeklyStep);
  const alert = newHourly !== null || newWeekly !== null;
  const parts: string[] = [];
  if (newHourly !== null)
    parts.push(`hourly quota crossed ${newHourly}% (now ${hourlyPct}%)`);
  if (newWeekly !== null)
    parts.push(`weekly quota crossed ${newWeekly}% (now ${weeklyPct}%)`);
  return {
    agent,
    hourlyPct,
    weeklyPct,
    hourlyStep,
    weeklyStep,
    ackHourlyPct: a.hourlyAckPct,
    ackWeeklyPct: a.weeklyAckPct,
    newHourlyThreshold: newHourly,
    newWeeklyThreshold: newWeekly,
    alert,
    message: alert
      ? `⚠ ${agent}: ${parts.join("; ")}. Ask the user to continue or stop.`
      : `${agent}: within acknowledged thresholds (hourly ${hourlyPct}%, weekly ${weeklyPct}%).`,
  };
}

/**
 * Record the user's decision and acknowledge the crossed thresholds so the next
 * alert only fires at the following multiple. Call this after the user chose
 * continue/stop for a crossing.
 */
export function acknowledgeQuota(
  agent: string,
  hourlyPct: number,
  weeklyPct: number,
  decision: "continue" | "stop",
): { agent: string; decision: "continue" | "stop"; ack: AgentAck } {
  const c = load();
  const a = c.agents[agent] ?? { hourlyAckPct: 0, weeklyAckPct: 0 };
  const hourlyStep = config.bridgeHourlyAlertPct;
  const weeklyStep = config.bridgeWeeklyAlertPct;
  a.hourlyAckPct = Math.max(
    a.hourlyAckPct,
    Math.floor(hourlyPct / hourlyStep) * hourlyStep,
  );
  a.weeklyAckPct = Math.max(
    a.weeklyAckPct,
    Math.floor(weeklyPct / weeklyStep) * weeklyStep,
  );
  c.agents[agent] = a;
  c.lastDecision = {
    agent,
    decision,
    hourlyPct,
    weeklyPct,
    at: new Date().toISOString(),
  };
  c.updatedAt = c.lastDecision.at;
  save(c);
  return { agent, decision, ack: a };
}

/** Reset acknowledged thresholds for an agent (e.g. when a quota window resets). */
export function resetQuota(agent?: string): QuotaContainer {
  const c = load();
  if (agent) delete c.agents[agent];
  else c.agents = {};
  c.updatedAt = new Date().toISOString();
  save(c);
  return c;
}
