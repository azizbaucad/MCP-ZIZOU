import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [, , toolName, rawArguments = "{}"] = process.argv;
if (!toolName) {
  console.error("Usage: node scripts/invoke-mcp.mjs <tool-name> '<json-arguments>'");
  process.exit(2);
}

let args;
try {
  args = JSON.parse(rawArguments);
} catch (error) {
  console.error(`Invalid JSON arguments: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}

const serverEntry = process.env.MCP_SERVER_ENTRY ?? "dist/server.js";
const forwardedEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    key === "DOTENV_CONFIG_PATH" ||
    key === "ELEVENLABS_API_KEY" ||
    key === "ELEVENLABS_API_KEY_FILE" ||
    key === "ELEVENLABS_API_BASE_URL" ||
    key === "ELEVENLABS_OUTPUT_ROOT" ||
    key === "ELEVENLABS_MODEL_ID" ||
    key === "ELEVENLABS_REQUEST_TIMEOUT_MS"
  ),
);
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
  cwd: process.cwd(),
  env: forwardedEnv,
});
const client = new Client({ name: "claude-agy-bridge-local-runner", version: "1.0.0" });

try {
  await client.connect(transport);
  const result = await client.callTool({ name: toolName, arguments: args });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  await client.close().catch(() => undefined);
}
