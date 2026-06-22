/**
 * Tool: run_agent_task
 *
 * Delegate an open-ended task to Codex and receive a structured execution
 * report: a result narrative plus discrete notes (assumptions, follow-ups,
 * caveats). Codex does not touch the repository; it reports what it would do
 * and produces any requested artifacts as text.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config } from "../config/env.js";
import { agentRouter } from "../services/agentRouter.js";
import { resolveWorkspace } from "../utils/files.js";
import { parseJsonLoose, toStringArray } from "../utils/json.js";
import {
  enforcePromptLimit,
  ok,
  handler,
  TargetSelector,
  isAuto,
  type TargetSelection,
} from "./shared.js";
import { logger } from "../utils/logger.js";

const inputSchema = {
  target: TargetSelector,
  task: z.string().min(1).describe("The task to delegate to the agent."),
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
  "You are Codex, executing a delegated task for Claude Code. You do NOT modify " +
  "the repository; you produce the requested output as text. Respond with STRICT " +
  "JSON only (no prose, no fences) matching:\n" +
  `{ "result": string, "notes": [string] }\n` +
  "'result' holds the full answer/artifact. 'notes' lists assumptions, caveats, " +
  "and recommended follow-up actions for the orchestrator.";

export function registerRunAgentTask(server: McpServer): void {
  server.registerTool(
    "run_agent_task",
    {
      title: "Run Agent Task",
      description:
        "Delegate an open-ended task to the chosen agent and get back a " +
        "structured execution report (result + notes). The agent never writes to the repo.",
      inputSchema,
      outputSchema,
    },
    handler<{ target: TargetSelection; task: string; workspace?: string }>("run_agent_task", async (args) => {
      enforcePromptLimit(args.task, "task");
      if (args.workspace) resolveWorkspace(args.workspace);

      const callArgs = {
        system: RUN_TASK_SYSTEM,
        prompt: `Task: ${args.task}\n\nProduce the execution report JSON.`,
        sandbox: "read-only" as const, // run_agent_task reports only; use delegate_task to write
        // Open-ended delegated task — may take minutes; use the agent budget.
        timeoutMs: config.agentTimeoutMs,
      };
      const result = isAuto(args.target)
        ? await agentRouter.route(
            { kind: "task", prompt: args.task, sandbox: "read-only" },
            callArgs,
          )
        : await agentRouter.complete(args.target, callArgs);

      const parsed = parseJsonLoose<{ result?: string; notes?: unknown }>(
        result.text,
      );
      if (!parsed) {
        logger.warn("run_agent_task output was not valid JSON; returning prose result.");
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
