#!/usr/bin/env node
/**
 * claude-agy-bridge — MCP server entry point.
 *
 * A Model Context Protocol server (stdio transport) that lets Claude Code
 * delegate work to the Antigravity `agy` CLI (driven through the user's account
 * login) and receive structured responses. Claude remains the orchestrator and
 * final decision maker.
 *
 * Lifecycle:
 *   1. Load + validate configuration (throws early on bad env).
 *   2. Probe the agy backend and log availability (to stderr — stdout is protocol).
 *   3. Register all tools.
 *   4. Connect the stdio transport and serve until the stream closes.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { config } from "./config/env.js";
import { logger } from "./utils/logger.js";
import { agyProvider } from "./services/agyProvider.js";
import { registerAllTools, TOOL_NAMES } from "./tools/index.js";

const SERVER_NAME = "claude-agy-bridge";
const SERVER_VERSION = "1.0.0";

async function main(): Promise<void> {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // Wire up every tool.
  registerAllTools(server);

  // Informative startup diagnostics (stderr only).
  const status = await agyProvider.status();
  logger.info("Starting claude-agy-bridge", {
    version: SERVER_VERSION,
    backendMode: status.mode,
    agyCliAvailable: status.cli,
    agyCliPath: config.agyCliPath,
    workspaceRoot: config.workspaceRoot,
    conversationsDir: config.agyConversationsDir,
    tools: TOOL_NAMES,
  });

  if (!status.cli) {
    logger.warn(
      "agy CLI is not available. Set AGY_CLI_PATH to the Antigravity CLI " +
        "executable and ensure you are logged in. The server will still start, " +
        "but agy-backed tool calls will error.",
    );
  }

  // Connect stdio transport. From here, stdout carries JSON-RPC only.
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("claude-agy-bridge connected over stdio and ready.");

  // Graceful shutdown on termination signals.
  const shutdown = async (signal: string): Promise<void> => {
    logger.info("Shutting down", { signal });
    try {
      await server.close();
    } catch (err) {
      logger.error("Error during shutdown", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error("Fatal error during startup", {
    error: err instanceof Error ? err.stack ?? err.message : String(err),
  });
  process.exit(1);
});
