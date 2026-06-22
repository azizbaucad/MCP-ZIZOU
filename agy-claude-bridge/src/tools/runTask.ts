/**
 * Tool: run_task
 *
 * Delegate an open-ended task to Codex and receive a structured execution
 * report: a result narrative plus discrete notes (assumptions, follow-ups,
 * caveats). Codex does not touch the repository; it reports what it would do
 * and produces any requested artifacts as text.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { codexProvider } from "../services/codexProvider.js";
import { config } from "../config/env.js";
import { resolveWorkspace } from "../utils/files.js";
import { parseJsonLoose, toStringArray } from "../utils/json.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";
import { logger } from "../utils/logger.js";

const inputSchema = {
  task: z.string().min(1).describe("The task to delegate to Codex."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  result: z.string().describe("The main result / narrative produced by Codex."),
  notes: z
    .array(z.string())
    .describe("Discrete notes: assumptions, caveats, follow-ups."),
  backend: z.string(),
};

const RUN_TASK_SYSTEM =
  "You are Claude, executing a delegated task for the calling agent (Codex or Agy). You do NOT modify " +
  "the repository; you produce the requested output as text. Respond with STRICT " +
  "JSON only (no prose, no fences) matching:\n" +
  `{ "result": string, "notes": [string] }\n` +
  "'result' holds the full answer/artifact. 'notes' lists assumptions, caveats, " +
  "and recommended follow-up actions for the orchestrator.";

export function registerRunTask(server: McpServer): void {
  server.registerTool(
    "run_task",
    {
      title: "Run Task",
      description:
        "Delegate an open-ended task to Claude and get back a structured " +
        "execution report (result + notes). Never writes to the repo.",
      inputSchema,
      outputSchema,
    },
    handler<{ task: string; workspace?: string }>("run_task", async (args) => {
      enforcePromptLimit(args.task, "task");
      if (args.workspace) resolveWorkspace(args.workspace);

      const result = await codexProvider.complete({
        system: RUN_TASK_SYSTEM,
        prompt: `Task: ${args.task}\n\nProduce the execution report JSON.`,
        sandbox: "read-only", // run_task reports only; use implement_task to write
        // Open-ended delegated task — may take minutes; use the agent budget.
        timeoutMs: config.agentTimeoutMs,
      });

      const parsed = parseJsonLoose<{ result?: string; notes?: unknown }>(
        result.text,
      );
      if (!parsed) {
        logger.warn("run_task output was not valid JSON; returning prose result.");
      }

      const structured = {
        result:
          parsed && typeof parsed.result === "string"
            ? parsed.result
            : result.text.trim(),
        notes: parsed ? toStringArray(parsed.notes) : [],
        backend: result.backend,
      };

      return ok(structured, structured.result);
    }),
  );
}
