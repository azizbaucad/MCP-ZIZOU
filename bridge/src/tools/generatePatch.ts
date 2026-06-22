/**
 * Tool: generate_patch
 *
 * Asks Codex to produce a unified `git diff` for a task. Codex NEVER writes to
 * the repository — this tool only returns the patch text. Claude (the
 * orchestrator) decides whether to apply it. Optional file context can be
 * supplied so Codex bases the diff on real current contents.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AgentTarget, config } from "../config/env.js";
import { agentRouter } from "../services/agentRouter.js";
import { readFilesSafe, renderFilesForPrompt } from "../utils/files.js";
import { enforcePromptLimit, ok, handler } from "./shared.js";

const inputSchema = {
  target: AgentTarget.describe("Which agent to ask for the patch."),
  task: z
    .string()
    .min(1)
    .describe("The change to implement, e.g. 'Add JWT authentication'."),
  files: z
    .array(z.string().min(1))
    .optional()
    .describe("Optional existing files to give Codex as context for the diff."),
  workspace: z
    .string()
    .optional()
    .describe("Optional workspace sub-directory (must stay inside the sandbox root)."),
};

const outputSchema = {
  patch: z.string().describe("A unified git diff (diff --git ...). May be empty if none produced."),
  backend: z.string(),
  truncatedFiles: z
    .array(z.string())
    .describe("Any context files that were truncated due to size limits."),
};

const PATCH_SYSTEM =
  "You are Codex, generating code changes for Claude Code. " +
  "CRITICAL RULES:\n" +
  "1. Output ONLY a unified diff in git format (lines starting with " +
  "'diff --git', '---', '+++', '@@', and +/-/space content lines).\n" +
  "2. Do NOT include explanations, prose, or markdown fences.\n" +
  "3. Do NOT modify any files yourself — you only emit the patch text.\n" +
  "4. Use correct a/ and b/ path prefixes and valid hunk headers.";

/** Strip accidental markdown fences so the returned patch is clean. */
function cleanPatch(text: string): string {
  const fenced = text.match(/```(?:diff|patch)?\s*([\s\S]*?)```/i);
  return (fenced?.[1] ?? text).trim();
}

export function registerGeneratePatch(server: McpServer): void {
  server.registerTool(
    "generate_patch",
    {
      title: "Generate Patch",
      description:
        "Have Codex produce a unified git diff for a task. Returns the patch " +
        "text only — never modifies files. Claude decides whether to apply it.",
      inputSchema,
      outputSchema,
    },
    handler<{ target: z.infer<typeof AgentTarget>; task: string; files?: string[]; workspace?: string }>(
      "generate_patch",
      async (args) => {
        let contextBlock = "";
        const truncatedFiles: string[] = [];

        if (args.files && args.files.length > 0) {
          const gathered = await readFilesSafe(args.files, args.workspace);
          for (const f of gathered) {
            if (f.truncated) truncatedFiles.push(f.requestedPath);
          }
          contextBlock =
            `\n\nCurrent file contents for context:\n\n${renderFilesForPrompt(gathered)}`;
        }

        const prompt =
          `Task: ${args.task}\n` +
          `Produce a unified git diff implementing this task.${contextBlock}`;

        enforcePromptLimit(prompt, "patch request");

        const result = await agentRouter.complete(args.target, {
          system: PATCH_SYSTEM,
          prompt,
          sandbox: "read-only", // emits diff text only; apply with apply_patch
          // Producing a full diff is agentic work — use the long agent budget.
          timeoutMs: config.agentTimeoutMs,
        });

        const patch = cleanPatch(result.text);

        return ok(
          { patch, backend: result.backend, truncatedFiles },
          patch || "(Codex returned no patch)",
        );
      },
    ),
  );
}
