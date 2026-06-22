/**
 * Tool: ask_codex
 *
 * The most primitive bridge tool — forward a prompt to Codex and return the
 * raw response. Claude uses this for free-form delegation where no particular
 * structure is needed.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { codexProvider } from "../services/codexProvider.js";
import { resolveWorkspace } from "../utils/files.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";

const inputSchema = {
  prompt: z.string().min(1, "prompt is required").describe("The prompt to send to Codex."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  response: z.string().describe("Codex's raw text response."),
  backend: z.string().describe("Which backend served the request (openai | codex-cli)."),
  model: z.string().optional().describe("Model identifier when known."),
  durationMs: z.number().describe("Wall-clock duration of the call."),
};

const SYSTEM_PROMPT =
  "You are Codex, a senior software engineering assistant acting as a secondary " +
  "agent to Claude Code. Be precise, technically rigorous, and concise. " +
  "Do not modify files; only produce text the orchestrator asked for.";

export function registerAskCodex(server: McpServer): void {
  server.registerTool(
    "ask_codex",
    {
      title: "Ask Codex",
      description:
        "Send a free-form prompt to Codex (OpenAI Responses API or Codex CLI) " +
        "and return the raw response. Use for general delegation/second opinions.",
      inputSchema,
      outputSchema,
    },
    handler<{ prompt: string; workspace?: string }>("ask_codex", async (args) => {
      enforcePromptLimit(args.prompt);
      // Validate the workspace path early so a bad sandbox path fails fast.
      if (args.workspace) resolveWorkspace(args.workspace);

      const result = await codexProvider.complete({
        system: SYSTEM_PROMPT,
        prompt: args.prompt,
        sandbox: "read-only", // ask_codex returns text only; use implement_task to write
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
