/**
 * Tool: compare_answers
 *
 * Given Claude's answer and Codex's answer to the same problem, ask Codex to
 * produce a structured comparison: agreements, differences, missing points, and
 * a final synthesis. This powers Claude's "second opinion / reconcile" flow.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agentRouter } from "../services/agentRouter.js";
import { parseJsonLoose, toStringArray } from "../utils/json.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";
import { logger } from "../utils/logger.js";
import type { ComparisonReport } from "../types/index.js";

const inputSchema = {
  claudeAnswer: z.string().min(1).describe("Claude's answer."),
  codexAnswer: z.string().min(1).describe("Codex's (or another agent's) answer."),
  context: z
    .string()
    .optional()
    .describe("Optional shared problem statement both answers address."),
};

const outputSchema = {
  agreements: z.array(z.string()),
  differences: z.array(z.string()),
  missingPoints: z.array(z.string()),
  synthesis: z.string(),
  backend: z.string(),
};

const COMPARE_SYSTEM =
  "You are an impartial technical adjudicator. Compare two answers objectively " +
  "and respond with STRICT JSON only (no prose, no fences) matching:\n" +
  `{
  "agreements": [string],
  "differences": [string],
  "missingPoints": [string],
  "synthesis": string
}\n` +
  "'missingPoints' = important points neither answer covered. 'synthesis' = the " +
  "best combined answer.";

function normalize(raw: string): ComparisonReport {
  const parsed = parseJsonLoose<Partial<ComparisonReport>>(raw);
  if (!parsed) {
    logger.warn("compare_answers output was not valid JSON; using prose synthesis.");
    return {
      agreements: [],
      differences: [],
      missingPoints: [],
      synthesis: raw.trim(),
    };
  }
  return {
    agreements: toStringArray(parsed.agreements),
    differences: toStringArray(parsed.differences),
    missingPoints: toStringArray(parsed.missingPoints),
    synthesis: typeof parsed.synthesis === "string" ? parsed.synthesis : "",
  };
}

export function registerCompareAnswers(server: McpServer): void {
  server.registerTool(
    "compare_answers",
    {
      title: "Compare Answers",
      description:
        "Compare Claude's answer with Codex's answer and return agreements, " +
        "differences, missing points, and a synthesized best answer.",
      inputSchema,
      outputSchema,
    },
    handler<{ claudeAnswer: string; codexAnswer: string; context?: string }>(
      "compare_answers",
      async (args) => {
        const prompt =
          (args.context ? `Problem context:\n${args.context}\n\n` : "") +
          `=== ANSWER A (Claude) ===\n${args.claudeAnswer}\n\n` +
          `=== ANSWER B (Codex) ===\n${args.codexAnswer}\n\n` +
          "Produce the comparison JSON.";

        enforcePromptLimit(prompt, "comparison payload");

        const result = await agentRouter.complete("codex", {
          system: COMPARE_SYSTEM,
          prompt,
          sandbox: "read-only",
        });

        const report = normalize(result.text);
        return ok(
          { ...report, backend: result.backend },
          report.synthesis || result.text,
        );
      },
    ),
  );
}
