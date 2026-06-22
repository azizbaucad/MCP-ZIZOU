/**
 * Bonus tool: multi_agent_review
 *
 * Orchestrates several specialized reviews IN PARALLEL — correctness, security,
 * performance, and maintainability — each through the shared review engine,
 * then aggregates them into one combined report. This demonstrates Claude using
 * the bridge to fan out work across multiple Codex "agents" and reconcile the
 * results.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentTarget } from "../config/env.js";
import { performReview } from "./reviewEngine.js";
import { ok, handler } from "./shared.js";
import { toMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";
import type { ReviewReport } from "../types/index.js";

/** The default agent lenses run for a multi-agent review. */
const AGENTS: Array<{ id: string; focus: string }> = [
  { id: "correctness", focus: "Correctness, edge cases, error handling, and logic bugs." },
  { id: "security", focus: "Security vulnerabilities, input validation, secrets, authz." },
  { id: "performance", focus: "Performance, complexity, allocations, and I/O patterns." },
  {
    id: "maintainability",
    focus: "Maintainability, readability, naming, structure, and test coverage.",
  },
];

const findingSchema = z.object({
  title: z.string(),
  detail: z.string(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  location: z.string().optional(),
});

const agentResultSchema = z.object({
  agent: z.string(),
  ok: z.boolean(),
  summary: z.string(),
  issues: z.array(findingSchema),
  risks: z.array(findingSchema),
  recommendations: z.array(z.string()),
  error: z.string().optional(),
});

const inputSchema = {
  target: AgentTarget.describe("Which agent should perform each review lens."),
  files: z
    .array(z.string().min(1))
    .min(1)
    .describe("Paths (inside the workspace sandbox) to review."),
  question: z
    .string()
    .optional()
    .describe("Optional overarching question for all agents."),
  agents: z
    .array(z.enum(["correctness", "security", "performance", "maintainability"]))
    .optional()
    .describe("Subset of agent lenses to run. Defaults to all four."),
  workspace: z.string().optional().describe("Optional workspace sub-directory."),
};

const outputSchema = {
  agentReports: z.array(agentResultSchema),
  combinedRecommendations: z.array(z.string()),
  totalIssues: z.number(),
  backend: z.string(),
};

export function registerMultiAgentReview(server: McpServer): void {
  server.registerTool(
    "multi_agent_review",
    {
      title: "Multi-Agent Review",
      description:
        "Run several specialized Codex reviews in parallel (correctness, " +
        "security, performance, maintainability) and aggregate them into one " +
        "combined report.",
      inputSchema,
      outputSchema,
    },
    handler<{
      target: z.infer<typeof AgentTarget>;
      files: string[];
      question?: string;
      agents?: string[];
      workspace?: string;
    }>("multi_agent_review", async (args) => {
      const selected =
        args.agents && args.agents.length > 0
          ? AGENTS.filter((a) => args.agents!.includes(a.id))
          : AGENTS;

      const baseQuestion = args.question ?? "Review this implementation.";

      // Fan out: run every agent concurrently. Failure of one agent must not
      // sink the whole call, so we capture per-agent errors.
      const settled = await Promise.allSettled(
        selected.map((a) =>
          performReview({
            target: args.target,
            files: args.files,
            question: baseQuestion,
            focus: a.focus,
            ...(args.workspace ? { workspace: args.workspace } : {}),
          }).then((r) => ({ agent: a.id, ...r })),
        ),
      );

      const agentReports = settled.map((res, idx) => {
        const agentId = selected[idx]!.id;
        if (res.status === "fulfilled") {
          const report: ReviewReport = res.value.report;
          return {
            agent: agentId,
            ok: true,
            summary: report.summary,
            issues: report.issues,
            risks: report.risks,
            recommendations: report.recommendations,
          };
        }
        logger.warn("multi_agent_review: agent failed", {
          agent: agentId,
          error: toMessage(res.reason),
        });
        return {
          agent: agentId,
          ok: false,
          summary: "",
          issues: [],
          risks: [],
          recommendations: [],
          error: toMessage(res.reason),
        };
      });

      // Aggregate: dedupe recommendations and count issues across agents.
      const recSet = new Set<string>();
      let totalIssues = 0;
      for (const r of agentReports) {
        totalIssues += r.issues.length;
        for (const rec of r.recommendations) recSet.add(rec);
      }

      // Determine the backend from the first successful agent.
      const firstOk = settled.find((s) => s.status === "fulfilled");
      const backend =
        firstOk && firstOk.status === "fulfilled" ? firstOk.value.backend : "unknown";

      const structured = {
        agentReports,
        combinedRecommendations: [...recSet],
        totalIssues,
        backend,
      };

      const human =
        `Multi-agent review (${backend}): ${agentReports.length} agents, ` +
        `${totalIssues} total issues, ` +
        `${structured.combinedRecommendations.length} unique recommendations.`;

      return ok(structured, human);
    }),
  );
}
