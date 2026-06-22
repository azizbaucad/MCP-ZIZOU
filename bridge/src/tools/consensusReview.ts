/**
 * Bonus tool: consensus_review
 *
 * Asks Codex to internally simulate several independent expert reviewers
 * (e.g. a security engineer, a performance engineer, a maintainability-focused
 * staff engineer), then reconcile their opinions into a single consensus
 * verdict with a confidence score. Useful when Claude wants a balanced,
 * multi-perspective second opinion in one call.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentTarget } from "../config/env.js";
import { agentRouter } from "../services/agentRouter.js";
import { readFilesSafe, renderFilesForPrompt } from "../utils/files.js";
import { parseJsonLoose, toStringArray } from "../utils/json.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";
import { logger } from "../utils/logger.js";

const inputSchema = {
  target: AgentTarget.describe("Which agent should perform the consensus review."),
  files: z
    .array(z.string().min(1))
    .min(1)
    .describe("Paths (inside the workspace sandbox) to review."),
  question: z
    .string()
    .min(1)
    .default("Is this implementation production-ready?")
    .describe("The decision the consensus should address."),
  reviewers: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Optional list of reviewer personas. Defaults to security, performance, " +
        "and maintainability experts.",
    ),
  workspace: z.string().optional().describe("Optional workspace sub-directory."),
};

const outputSchema = {
  verdict: z
    .string()
    .describe("The consensus verdict (e.g. approve / approve-with-changes / reject)."),
  confidence: z.number().describe("Consensus confidence, 0.0–1.0."),
  consensusPoints: z.array(z.string()).describe("Points all reviewers agreed on."),
  dissent: z.array(z.string()).describe("Points where reviewers disagreed."),
  recommendations: z.array(z.string()),
  backend: z.string(),
};

const DEFAULT_REVIEWERS = [
  "a senior security engineer",
  "a performance engineer",
  "a staff engineer focused on maintainability and correctness",
];

function buildSystem(reviewers: string[]): string {
  return (
    "You are a panel of independent expert code reviewers: " +
    reviewers.join(", ") +
    ". Each reviewer forms an opinion independently; then you reconcile them " +
    "into a consensus. Respond with STRICT JSON only (no prose, no fences) " +
    "matching:\n" +
    `{
  "verdict": string,
  "confidence": number,
  "consensusPoints": [string],
  "dissent": [string],
  "recommendations": [string]
}`
  );
}

export function registerConsensusReview(server: McpServer): void {
  server.registerTool(
    "consensus_review",
    {
      title: "Consensus Review",
      description:
        "Codex simulates a panel of expert reviewers and reconciles them into a " +
        "single consensus verdict with a confidence score.",
      inputSchema,
      outputSchema,
    },
    handler<{
      target: z.infer<typeof AgentTarget>;
      files: string[];
      question?: string;
      reviewers?: string[];
      workspace?: string;
    }>("consensus_review", async (args) => {
      const reviewers =
        args.reviewers && args.reviewers.length > 0
          ? args.reviewers
          : DEFAULT_REVIEWERS;

      const files = await readFilesSafe(args.files, args.workspace);
      const prompt =
        `Decision to reach consensus on: ${args.question ?? "Is this production-ready?"}\n\n` +
        `Files under review (${files.length}):\n\n${renderFilesForPrompt(files)}\n\n` +
        "Produce the consensus JSON object.";

      enforcePromptLimit(prompt, "consensus payload");

      const result = await agentRouter.complete(args.target, {
        system: buildSystem(reviewers),
        prompt,
        sandbox: "read-only",
      });

      const parsed = parseJsonLoose<Record<string, unknown>>(result.text);
      if (!parsed) logger.warn("consensus_review output was not valid JSON.");

      const confidenceRaw = parsed?.confidence;
      const confidence =
        typeof confidenceRaw === "number" && confidenceRaw >= 0 && confidenceRaw <= 1
          ? confidenceRaw
          : 0;

      const structured = {
        verdict:
          parsed && typeof parsed.verdict === "string"
            ? parsed.verdict
            : result.text.trim().slice(0, 200),
        confidence,
        consensusPoints: toStringArray(parsed?.consensusPoints),
        dissent: toStringArray(parsed?.dissent),
        recommendations: toStringArray(parsed?.recommendations),
        backend: result.backend,
      };

      return ok(
        structured,
        `Consensus verdict: ${structured.verdict} (confidence ${structured.confidence}).`,
      );
    }),
  );
}
