/**
 * Tool: ask_claude
 *
 * The most primitive bridge tool — forward a prompt to Claude and return the
 * raw response. The calling agent (Codex / Agy) uses this for free-form
 * delegation where no particular structure is needed.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { codexProvider } from "../services/codexProvider.js";
import { resolveWorkspace } from "../utils/files.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";

const inputSchema = {
  prompt: z.string().min(1, "prompt is required").describe("The prompt to send to Claude."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  response: z.string().describe("Claude's raw text response."),
  backend: z.string().describe("Which backend served the request (claude-cli)."),
  model: z.string().optional().describe("Model identifier when known."),
  durationMs: z.number().describe("Wall-clock duration of the call."),
};

const SYSTEM_PROMPT =
  "You are Claude, a senior software engineering assistant invoked as a " +
  "secondary agent by another coding agent (Codex or Agy). Be precise, " +
  "technically rigorous, and concise. Do not modify files; only produce the " +
  "text the caller asked for.";

export function registerAskCodex(server: McpServer): void {
  server.registerTool(
    "ask_claude",
    {
      title: "Ask Claude",
      description:
        "Send a free-form prompt to Claude (via the Claude Code CLI) and return " +
        "the raw response. Use for general delegation / second opinions.",
      inputSchema,
      outputSchema,
    },
    handler<{ prompt: string; workspace?: string }>("ask_claude", async (args) => {
      enforcePromptLimit(args.prompt);
      // Validate the workspace path early so a bad sandbox path fails fast.
      if (args.workspace) resolveWorkspace(args.workspace);

      const result = await codexProvider.complete({
        system: SYSTEM_PROMPT,
        prompt: args.prompt,
        sandbox: "read-only", // ask_claude returns text only; use implement_task to write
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
