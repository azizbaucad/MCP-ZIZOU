/**
 * Bonus tools: security_review & performance_review.
 *
 * Both are thin specializations of the shared review engine — they simply fix a
 * review "focus" lens. Defining them via a small factory keeps them DRY and
 * makes adding future specialized audits (accessibility, concurrency, …) a
 * one-liner.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentTarget } from "../config/env.js";
import { performReview } from "./reviewEngine.js";
import { ok, handler } from "./shared.js";

const findingSchema = z.object({
  title: z.string(),
  detail: z.string(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  location: z.string().optional(),
});

const inputSchema = {
  target: AgentTarget.describe("Which agent should perform the audit."),
  files: z
    .array(z.string().min(1))
    .min(1)
    .describe("Paths (inside the workspace sandbox) to audit."),
  question: z
    .string()
    .optional()
    .describe("Optional extra instruction to focus the audit."),
  workspace: z.string().optional().describe("Optional workspace sub-directory."),
};

const outputSchema = {
  summary: z.string(),
  issues: z.array(findingSchema),
  risks: z.array(findingSchema),
  recommendations: z.array(z.string()),
  backend: z.string(),
};

/** Register a focused-review tool with a fixed lens. */
function registerFocusedReview(
  server: McpServer,
  name: string,
  title: string,
  description: string,
  focus: string,
  defaultQuestion: string,
): void {
  server.registerTool(
    name,
    { title, description, inputSchema, outputSchema },
    handler<{ target: z.infer<typeof AgentTarget>; files: string[]; question?: string; workspace?: string }>(
      name,
      async (args) => {
        const { report, backend } = await performReview({
          target: args.target,
          files: args.files,
          question: args.question ?? defaultQuestion,
          focus,
          ...(args.workspace ? { workspace: args.workspace } : {}),
        });
        return ok({ ...report, backend });
      },
    ),
  );
}

export function registerSecurityReview(server: McpServer): void {
  registerFocusedReview(
    server,
    "security_review",
    "Security Review",
    "Have Codex audit files specifically for security vulnerabilities " +
      "(injection, auth flaws, secrets, unsafe deserialization, SSRF, etc.).",
    "Security audit. Identify vulnerabilities, insecure patterns, exposed " +
      "secrets, missing validation/authz, and supply-chain risks. Map findings " +
      "to CWE/OWASP categories where relevant and prioritize by severity.",
    "Perform a thorough security review.",
  );
}

export function registerPerformanceReview(server: McpServer): void {
  registerFocusedReview(
    server,
    "performance_review",
    "Performance Review",
    "Have Codex audit files for performance problems (algorithmic complexity, " +
      "N+1 queries, allocations, blocking I/O, caching opportunities).",
    "Performance audit. Identify hot paths, algorithmic inefficiencies, " +
      "unnecessary allocations/copies, N+1 queries, blocking I/O on hot paths, " +
      "and missed caching/batching opportunities. Estimate impact.",
    "Perform a thorough performance review.",
  );
}
