// End-to-end test harness for the reverse bridges.
// Spawns a bridge's MCP server, speaks newline-delimited JSON-RPC over stdio,
// runs initialize -> tools/list -> tools/call(ask_claude), and prints results.
// Usage: node e2e-reverse-test.mjs <dist/server.js path> [toolName]
import { spawn } from "node:child_process";

const serverPath = process.argv[2];
const tool = process.argv[3] || "ask_claude";
if (!serverPath) {
  console.error("usage: node e2e-reverse-test.mjs <server.js> [tool]");
  process.exit(2);
}

const env = {
  ...process.env,
  BACKEND: "cli",
  WORKSPACE_ROOT: "C:/Users/Precision/Desktop",
  CLAUDE_CLI_PATH: "C:/Users/Precision/AppData/Roaming/npm/claude.cmd",
  CODEX_CLI_PATH: "C:/Users/Precision/AppData/Roaming/npm/codex.cmd",
  AGY_CLI_PATH: "C:/Users/Precision/AppData/Local/agy/bin/agy.exe",
  BRIDGE_TARGETS: "claude,codex,agy",
  BROWSER_HEADLESS: "true",
  LOG_LEVEL: "error",
};

const child = spawn("node", [serverPath], { env, stdio: ["pipe", "pipe", "pipe"] });

let buf = "";
const pending = new Map();
child.stdout.on("data", (d) => {
  buf += d.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
child.stderr.on("data", (d) => {
  const s = d.toString("utf8");
  if (/error|fatal/i.test(s)) process.stderr.write("[server] " + s);
});

let nextId = 1;
function rpc(method, params) {
  const id = nextId++;
  const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout on ${method}`)), 120000);
    pending.set(id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(payload);
  });
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}

const out = (label, v) => console.log(label, typeof v === "string" ? v : JSON.stringify(v));

try {
  const init = await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "e2e-reverse-test", version: "1.0.0" },
  });
  out("[initialize] serverInfo:", init.result?.serverInfo);
  notify("notifications/initialized", {});

  const list = await rpc("tools/list", {});
  const names = (list.result?.tools || []).map((t) => t.name);
  out("[tools/list] count:", names.length);
  out("[tools/list] has " + tool + ":", names.includes(tool));

  // argv[4] = JSON arguments (generic), argv[5] = expected substring token.
  const jsonArgs = process.argv[4];
  const expectToken = process.argv[5];
  const args = jsonArgs
    ? JSON.parse(jsonArgs)
    : tool === "implement_task"
      ? {
          task:
            "Create a file named e2e-proof.txt in the current workspace whose " +
            "entire content is exactly the line: DELEGATED_OK",
          workspace: "MCP/_e2e_tmp",
          sandbox: "workspace-write",
        }
      : { prompt: "Reply with exactly this token and nothing else: E2E_OK" };

  const call = await rpc("tools/call", { name: tool, arguments: args });
  const text =
    call.result?.content?.map((c) => c.text).join("") ??
    JSON.stringify(call.result);
  const structured = call.result?.structuredContent;
  out("[tools/call] backend:", structured?.backend);
  if (structured?.changedFiles) out("[tools/call] changedFiles:", structured.changedFiles);
  out("[tools/call] response text:", (text || "").slice(0, 400));
  const token =
    expectToken ?? (tool === "implement_task" ? "DELEGATED_OK" : "E2E_OK");
  const passed = token
    ? (text || "").toUpperCase().includes(token.toUpperCase())
    : Boolean(text && text.trim().length > 0);
  out("\n=== RESULT:", passed ? "PASS ✅" : "FAIL ❌");
  child.kill();
  process.exit(passed ? 0 : 1);
} catch (err) {
  console.error("E2E ERROR:", err.message);
  child.kill();
  process.exit(1);
}
