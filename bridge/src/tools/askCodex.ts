/**
 * Tool: ask_agent
 *
 * Forward a prompt to a selected agent and return the raw response. Use for
 * free-form delegation where no particular structure is needed.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agentRouter } from "../services/agentRouter.js";
import { resolveWorkspace } from "../utils/files.js";
import {
  enforcePromptLimit,
  ok,
  handler,
  TargetSelector,
  isAuto,
  type TargetSelection,
} from "./shared.js";

const inputSchema = {
  target: TargetSelector,
  prompt: z.string().min(1, "prompt is required").describe("The prompt to send to the agent."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  response: z.string().describe("The agent's raw text response."),
  backend: z.string().describe("Which backend served the request."),
  model: z.string().optional().describe("Model identifier when known."),
  durationMs: z.number().describe("Wall-clock duration of the call."),
};

const SYSTEM_PROMPT =
  "You are Codex, a senior software engineering assistant acting as a secondary " +
  "agent to Claude Code. Be precise, technically rigorous, and concise. " +
  "Do not modify files; only produce text the orchestrator asked for.";

export function registerAskAgent(server: McpServer): void {
  server.registerTool(
    "ask_agent",
    {
      title: "Ask Agent",
      description:
        "Ask another agent (Claude, Codex, or Agy) a free-form question; " +
        "returns its answer.",
      inputSchema,
      outputSchema,
    },
    handler<{ target: TargetSelection; prompt: string; workspace?: string }>(
      "ask_agent",
      async (args) => {
        enforcePromptLimit(args.prompt);
        // Validate the workspace path early so a bad sandbox path fails fast.
        if (args.workspace) resolveWorkspace(args.workspace);

        const callArgs = {
          system: SYSTEM_PROMPT,
          prompt: args.prompt,
          sandbox: "read-only" as const,
        };
        const result = isAuto(args.target)
          ? await agentRouter.route(
              { kind: "qa", prompt: args.prompt, sandbox: "read-only" },
              callArgs,
            )
          : await agentRouter.complete(args.target, callArgs);

        return ok(
          {
            response: result.text,
            backend: result.backend,
            model: result.model,
            durationMs: result.durationMs,
          },
          result.text,
        );
      },
    ),
  );
}
