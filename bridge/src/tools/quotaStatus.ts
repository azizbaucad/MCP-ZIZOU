/**
 * Tool: quota_status
 *
 * Stateful quota threshold alerting. The orchestrating agent feeds the current
 * usage percentages it can read for a given agent (e.g. AGY's 5-hour limit →
 * hourly, weekly limit → weekly). The tool reports whether a NEW threshold was
 * crossed (default every 20% hourly / 3% weekly), so the orchestrator can ask
 * the user to continue or stop. Pass `acknowledge` to record the decision and
 * advance the acknowledged level (re-alert only at the next multiple).
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ok, handler } from "./shared.js";
import {
  checkQuota,
  acknowledgeQuota,
  resetQuota,
} from "../services/quotaService.js";

const inputSchema = {
  agent: z
    .string()
    .min(1)
    .describe("Agent whose quota is being tracked (e.g. claude | codex | agy)."),
  hourlyPct: z
    .number()
    .min(0)
    .max(100)
    .describe("Current percent of the HOURLY quota used (e.g. AGY 5-hour limit)."),
  weeklyPct: z
    .number()
    .min(0)
    .max(100)
    .describe("Current percent of the WEEKLY quota used."),
  acknowledge: z
    .enum(["continue", "stop"])
    .optional()
    .describe(
      "Record the user's decision for the crossed threshold and advance the " +
        "acknowledged level (so the next alert fires only at the next multiple).",
    ),
  reset: z
    .boolean()
    .optional()
    .describe("Reset acknowledged thresholds for this agent (quota window reset)."),
};

const outputSchema = {
  alert: z.boolean().describe("True when a new threshold was crossed."),
  message: z.string(),
  newHourlyThreshold: z.number().nullable(),
  newWeeklyThreshold: z.number().nullable(),
  ackHourlyPct: z.number().optional(),
  ackWeeklyPct: z.number().optional(),
  decision: z.string().optional(),
};

export function registerQuotaStatus(server: McpServer): void {
  server.registerTool(
    "quota_status",
    {
      title: "Quota Status / Alert",
      description:
        "Track per-agent quota usage against incremental thresholds (default " +
        "20% hourly / 3% weekly) and report when a new threshold is crossed so " +
        "the orchestrator can ask the user to continue or stop. Pass " +
        "`acknowledge` to record the decision; `reset` when the window resets.",
      inputSchema,
      outputSchema,
    },
    handler<{
      agent: string;
      hourlyPct: number;
      weeklyPct: number;
      acknowledge?: "continue" | "stop";
      reset?: boolean;
    }>("quota_status", async (args) => {
      if (args.reset) {
        resetQuota(args.agent);
      }
      if (args.acknowledge) {
        const r = acknowledgeQuota(
          args.agent,
          args.hourlyPct,
          args.weeklyPct,
          args.acknowledge,
        );
        return ok(
          {
            alert: false,
            message: `Recorded "${args.acknowledge}" for ${args.agent}; acknowledged hourly ${r.ack.hourlyAckPct}% / weekly ${r.ack.weeklyAckPct}%.`,
            newHourlyThreshold: null,
            newWeeklyThreshold: null,
            ackHourlyPct: r.ack.hourlyAckPct,
            ackWeeklyPct: r.ack.weeklyAckPct,
            decision: r.decision,
          },
          `Decision recorded: ${args.acknowledge}.`,
        );
      }
      const c = checkQuota(args.agent, args.hourlyPct, args.weeklyPct);
      return ok(
        {
          alert: c.alert,
          message: c.message,
          newHourlyThreshold: c.newHourlyThreshold,
          newWeeklyThreshold: c.newWeeklyThreshold,
          ackHourlyPct: c.ackHourlyPct,
          ackWeeklyPct: c.ackWeeklyPct,
        },
        c.message,
      );
    }),
  );
}
