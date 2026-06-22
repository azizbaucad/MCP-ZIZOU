/**
 * Shared helpers for MCP tool handlers.
 *
 * Centralizes: prompt-size enforcement, the standard MCP result envelope
 * (text content + structuredContent), and consistent error formatting. Each
 * tool stays focused on its own prompt engineering and output shaping.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { config } from "../config/env.js";
import { BridgeValidationError, toMessage } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/** Reject prompts/aggregate text that exceed the configured character limit. */
export function enforcePromptLimit(text: string, label = "prompt"): void {
  if (text.length > config.maxPromptChars) {
    throw new BridgeValidationError(
      `${label} too large: ${text.length} chars, limit is ${config.maxPromptChars}.`,
    );
  }
}

/**
 * Build a successful MCP tool result. We return BOTH a human-readable text
 * block (so any MCP client can display something) and `structuredContent`
 * matching the tool's declared output schema (so programmatic clients like
 * Claude Code get typed data).
 */
export function ok<T extends Record<string, unknown>>(
  structured: T,
  humanText?: string,
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: humanText ?? JSON.stringify(structured, null, 2),
      },
    ],
    structuredContent: structured,
  };
}

/** Build an error MCP tool result (isError = true) with a typed code. */
export function fail(err: unknown): CallToolResult {
  const message = toMessage(err);
  const code =
    err && typeof err === "object" && "code" in err
      ? String((err as { code: unknown }).code)
      : "UNKNOWN";
  logger.error("Tool execution failed", { code, message });
  return {
    isError: true,
    content: [{ type: "text", text: `[${code}] ${message}` }],
    structuredContent: { error: { code, message } },
  };
}

/**
 * Wrap a tool handler with uniform try/catch + structured logging so each tool
 * body stays clean. `name` is used purely for log correlation.
 */
export function handler<Args>(
  name: string,
  fn: (args: Args) => Promise<CallToolResult>,
): (args: Args) => Promise<CallToolResult> {
  return async (args: Args) => {
    const started = Date.now();
    logger.info("Tool invoked", { tool: name });
    try {
      const result = await fn(args);
      logger.info("Tool completed", { tool: name, ms: Date.now() - started });
      return result;
    } catch (err) {
      return fail(err);
    }
  };
}
