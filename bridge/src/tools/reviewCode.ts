/**
 * Tool: review_code
 *
 * Reads the requested files, sends them to Codex with a review question, and
 * returns a structured report (summary, issues, risks, recommendations).
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentTarget, config } from "../config/env.js";
import { performReview } from "./reviewEngine.js";
import { ok, handler } from "./shared.js";

const findingSchema = z.object({
  title: z.string(),
  detail: z.string(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  location: z.string().optional(),
});

const inputSchema = {
  target: AgentTarget.describe("Which agent should perform the review."),
  files: z
    .array(z.string().min(1))
    .min(1, "at least one file is required")
    .describe("Paths (inside the workspace sandbox) to review."),
  question: z
    .string()
    .min(1)
    .default("Review this implementation")
    .describe("What Codex should focus on while reviewing."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  summary: z.string(),
  issues: z.array(findingSchema),
  risks: z.array(findingSchema),
  recommendations: z.array(z.string()),
  backend: z.string(),
};

export function registerReviewCode(server: McpServer): void {
  server.registerTool(
    "review_code",
    {
      title: "Review Code",
      description:
        "Read one or more files and have Codex review them, returning a " +
        "structured report: summary, issues, risks, and recommendations.",
      inputSchema,
      outputSchema,
    },
    handler<{ target: z.infer<typeof AgentTarget>; files: string[]; question?: string; workspace?: string }>(
      "review_code",
      async (args) => {
        const { report, backend } = await performReview({
          target: args.target,
          files: args.files,
          question: args.question ?? "Review this implementation",
          ...(args.workspace ? { workspace: args.workspace } : {}),
        });

        const human =
          `Review (${backend}) — sandbox ${config.workspaceRoot}\n\n` +
          `Summary: ${report.summary}\n\n` +
          `Issues: ${report.issues.length} | Risks: ${report.risks.length} | ` +
          `Recommendations: ${report.recommendations.length}`;

        return ok({ ...report, backend }, human);
      },
    ),
  );
}
