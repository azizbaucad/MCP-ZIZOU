/**
 * Tool registry.
 *
 * Single place that wires every MCP tool into the server. Adding a new tool is
 * a two-line change here (import + register call), keeping `server.ts` clean.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerAskCodex } from "./askCodex.js";
import { registerReviewCode } from "./reviewCode.js";
import { registerGeneratePatch } from "./generatePatch.js";
import { registerApplyPatch } from "./applyPatch.js";
import { registerCompareAnswers } from "./compareAnswers.js";
import { registerRunTask } from "./runTask.js";
import { registerImplementTask } from "./implementTask.js";

// Bonus / specialized tools
import { registerSecurityReview, registerPerformanceReview } from "./focusedReviews.js";
import { registerConsensusReview } from "./consensusReview.js";
import { registerMultiAgentReview } from "./multiAgentReview.js";

// Account usage / quota
import { registerAgyUsage } from "./agyUsage.js";
import { registerElevenLabs } from "./elevenLabs.js";

// Browser / live visual testing tools
import {
  registerBrowserNavigate,
  registerBrowserAct,
  registerBrowserInspect,
  registerBrowserScreenshot,
  registerBrowserEval,
  registerBrowserClose,
  registerVisualTest,
} from "./browser.js";

/** Register all tools on the given MCP server. */
export function registerAllTools(server: McpServer): void {
  // Core tools
  registerAskCodex(server); // exposes ask_agy
  registerReviewCode(server);
  registerGeneratePatch(server);
  registerApplyPatch(server);
  registerCompareAnswers(server);
  registerRunTask(server);
  registerImplementTask(server);

  // Bonus tools
  registerSecurityReview(server);
  registerPerformanceReview(server);
  registerConsensusReview(server);
  registerMultiAgentReview(server);

  // Account usage / quota
  registerAgyUsage(server);
  registerElevenLabs(server);

  // Browser / live visual testing tools
  registerBrowserNavigate(server);
  registerBrowserAct(server);
  registerBrowserInspect(server);
  registerBrowserScreenshot(server);
  registerBrowserEval(server);
  registerBrowserClose(server);
  registerVisualTest(server);
}

/** Names of every registered tool (for diagnostics / startup logging). */
export const TOOL_NAMES = [
  "ask_agy",
  "review_code",
  "generate_patch",
  "apply_patch",
  "compare_answers",
  "run_task",
  "implement_task",
  "security_review",
  "performance_review",
  "consensus_review",
  "multi_agent_review",
  "agy_usage",
  "elevenlabs_status",
  "elevenlabs_account_status",
  "elevenlabs_list_voices",
  "elevenlabs_synthesize",
  "elevenlabs_synthesize_batch",
  "elevenlabs_wait_for_assets",
  "browser_navigate",
  "browser_act",
  "browser_inspect",
  "browser_screenshot",
  "browser_eval",
  "browser_close",
  "visual_test",
] as const;
