/**
 * Tool registry.
 *
 * Single place that wires every MCP tool into the server. Adding a new tool is
 * a two-line change here (import + register call), keeping `server.ts` clean.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerAskAgent } from "./askCodex.js";
import { registerReviewCode } from "./reviewCode.js";
import { registerGeneratePatch } from "./generatePatch.js";
import { registerApplyPatch } from "./applyPatch.js";
import { registerCompareAnswers } from "./compareAnswers.js";
import { registerRunAgentTask } from "./runTask.js";
import { registerDelegateTask } from "./implementTask.js";
import { registerQuotaStatus } from "./quotaStatus.js";

// Bonus / specialized tools
import { registerSecurityReview, registerPerformanceReview } from "./focusedReviews.js";
import { registerConsensusReview } from "./consensusReview.js";
import { registerMultiAgentReview } from "./multiAgentReview.js";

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
  registerAskAgent(server);
  registerReviewCode(server);
  registerGeneratePatch(server);
  registerApplyPatch(server);
  registerCompareAnswers(server);
  registerRunAgentTask(server);
  registerDelegateTask(server);
  registerQuotaStatus(server);

  // Bonus tools
  registerSecurityReview(server);
  registerPerformanceReview(server);
  registerConsensusReview(server);
  registerMultiAgentReview(server);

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
  "ask_agent",
  "review_code",
  "generate_patch",
  "apply_patch",
  "compare_answers",
  "run_agent_task",
  "delegate_task",
  "quota_status",
  "security_review",
  "performance_review",
  "consensus_review",
  "multi_agent_review",
  "browser_navigate",
  "browser_act",
  "browser_inspect",
  "browser_screenshot",
  "browser_eval",
  "browser_close",
  "visual_test",
] as const;
