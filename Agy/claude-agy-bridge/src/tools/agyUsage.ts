/**
 * Tool: agy_usage
 *
 * Powers the `/usage-claude-agy` command. Returns the Antigravity "Models &
 * Quota" panel (account, tier, per-group weekly / 5-hour limits as bars) by
 * calling the Code Assist quota endpoint with the user's account credentials.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getUsageReport } from "../services/quotaService.js";
import { ok, handler } from "./shared.js";

const inputSchema = {
  includeRaw: z
    .boolean()
    .optional()
    .describe(
      "Include the raw loadCodeAssist payload (for debugging when the quota " +
        "panel looks incomplete).",
    ),
};

const outputSchema = {
  account: z.string().describe("Active Antigravity account email."),
  tier: z.string().optional().describe("Plan / tier name when reported."),
  rendered: z.string().describe("Human-readable Models & Quota panel."),
  groups: z
    .array(z.record(z.string(), z.unknown()))
    .describe("Structured quota groups (weekly / five-hour usage)."),
  note: z.string().optional().describe("Diagnostic note when quota is partial."),
};

export function registerAgyUsage(server: McpServer): void {
  server.registerTool(
    "agy_usage",
    {
      title: "agy Usage & Quota",
      description:
        "Show the Antigravity model usage and quota for the logged-in account " +
        "(GEMINI / CLAUDE+GPT groups, weekly and 5-hour limits). Backs the " +
        "/usage-claude-agy command.",
      inputSchema,
      outputSchema,
    },
    handler<{ includeRaw?: boolean }>("agy_usage", async (args) => {
      const report = await getUsageReport(args.includeRaw ?? false);
      return ok(
        {
          account: report.account,
          tier: report.tier,
          rendered: report.rendered,
          groups: report.groups as unknown as Array<Record<string, unknown>>,
          note: report.note,
          raw: report.raw,
        },
        report.rendered,
      );
    }),
  );
}
