/**
 * Tool: ask_agy
 *
 * The most primitive bridge tool — forward a prompt to Agy and return the
 * raw response. Claude uses this for free-form delegation where no particular
 * structure is needed.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { agyProvider } from "../services/agyProvider.js";
import { resolveWorkspace } from "../utils/files.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";

const inputSchema = {
  prompt: z.string().min(1, "prompt is required").describe("The prompt to send to Agy."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  response: z.string().describe("Agy's raw text response."),
  backend: z.string().describe("Which backend served the request (agy-cli)."),
  model: z.string().optional().describe("Model identifier when known."),
  durationMs: z.number().describe("Wall-clock duration of the call."),
};

const SYSTEM_PROMPT =
  "You are Agy, a senior software engineering assistant acting as a secondary " +
  "agent to Claude Code. Be precise, technically rigorous, and concise. " +
  "Do not modify files; only produce text the orchestrator asked for.";

export function registerAskCodex(server: McpServer): void {
  server.registerTool(
    "ask_agy",
    {
      title: "Ask Agy",
      description:
        "Send a free-form prompt to Agy (Antigravity CLI, account-based) " +
        "and return the raw response. Use for general delegation/second opinions.",
      inputSchema,
      outputSchema,
    },
    handler<{ prompt: string; workspace?: string }>("ask_agy", async (args) => {
      enforcePromptLimit(args.prompt);
      // Validate the workspace path early so a bad sandbox path fails fast.
      if (args.workspace) resolveWorkspace(args.workspace);

      const result = await agyProvider.complete({
        system: SYSTEM_PROMPT,
        prompt: args.prompt,
        sandbox: "read-only", // ask_agy returns text only; use implement_task to write
      });

      return ok(
        {
          response: result.text,
          backend: result.backend,
          model: result.model,
          durationMs: result.durationMs,
        },
        result.text,
      );
    }),
  );
}
