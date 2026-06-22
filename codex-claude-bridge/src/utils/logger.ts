/**
 * Minimal structured logger.
 *
 * IMPORTANT: an MCP stdio server speaks JSON-RPC over **stdout**. Writing
 * anything that is not protocol traffic to stdout corrupts the stream, so all
 * log output goes to **stderr**. Logs are emitted as single-line JSON for easy
 * machine parsing while remaining human-readable.
 */

import { config, type LogLevel } from "../config/env.js";

const LEVEL_WEIGHT: Record<Exclude<LogLevel, "silent">, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function enabled(level: Exclude<LogLevel, "silent">): boolean {
  if (config.logLevel === "silent") return false;
  return LEVEL_WEIGHT[level] >= LEVEL_WEIGHT[config.logLevel];
}

/** Serialize a log record to a single JSON line on stderr. */
function emit(
  level: Exclude<LogLevel, "silent">,
  message: string,
  context?: Record<string, unknown>,
): void {
  if (!enabled(level)) return;
  const record = {
    ts: new Date().toISOString(),
    level,
    service: "codex-claude-bridge",
    message,
    ...(context ?? {}),
  };
  // Never use stdout — it is reserved for the MCP protocol.
  process.stderr.write(`${JSON.stringify(record)}\n`);
}

export const logger = {
  debug: (msg: string, ctx?: Record<string, unknown>) => emit("debug", msg, ctx),
  info: (msg: string, ctx?: Record<string, unknown>) => emit("info", msg, ctx),
  warn: (msg: string, ctx?: Record<string, unknown>) => emit("warn", msg, ctx),
  error: (msg: string, ctx?: Record<string, unknown>) => emit("error", msg, ctx),
};
