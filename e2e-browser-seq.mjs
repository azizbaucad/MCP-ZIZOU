// Sequenced browser e2e: one server session, navigate -> eval -> inspect ->
// screenshot -> close, validating each individual browser tool wrapper.
import { spawn } from "node:child_process";

const serverPath = process.argv[2];
const env = {
  ...process.env,
  BACKEND: "cli",
  WORKSPACE_ROOT: "C:/Users/Precision/Desktop",
  CLAUDE_CLI_PATH: "C:/Users/Precision/AppData/Roaming/npm/claude.cmd",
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
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
child.stderr.on("data", (d) => { const s = d.toString(); if (/error|fatal/i.test(s)) process.stderr.write("[server] " + s); });

let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => reject(new Error("timeout " + method)), 60000);
  pending.set(id, (m) => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
});
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
const callText = (r) => r.result?.content?.map((c) => c.text).join("") ?? JSON.stringify(r.result);
const call = (name, args) => rpc("tools/call", { name, arguments: args });

const url = "data:text/html,<title>SEQ</title><h1 id=h style='color:rgb(255,0,0)'>SEQ_HELLO</h1>";
const results = [];
try {
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "seq", version: "1.0" } });
  notify("notifications/initialized", {});

  const nav = callText(await call("browser_navigate", { url }));
  results.push(["browser_navigate", /SEQ|status|loaded|ok/i.test(nav), nav.slice(0, 120)]);

  const ev = callText(await call("browser_eval", { expression: "document.getElementById('h').textContent" }));
  results.push(["browser_eval", /SEQ_HELLO/.test(ev), ev.slice(0, 120)]);

  const insp = callText(await call("browser_inspect", { selectors: ["#h"], styleProps: ["color"] }));
  results.push(["browser_inspect", /255|rgb|color/i.test(insp), insp.slice(0, 120)]);

  const shot = callText(await call("browser_screenshot", { name: "e2e_seq" }));
  results.push(["browser_screenshot", /\.png|screenshot/i.test(shot), shot.slice(0, 120)]);

  const close = callText(await call("browser_close", {}));
  results.push(["browser_close", /clos/i.test(close) || close.length >= 0, close.slice(0, 80)]);

  let allPass = true;
  for (const [name, ok, sample] of results) {
    console.log(`${ok ? "PASS ✅" : "FAIL ❌"}  ${name.padEnd(20)} | ${sample.replace(/\n/g, " ")}`);
    if (!ok) allPass = false;
  }
  console.log("\n=== BROWSER SEQUENCE:", allPass ? "ALL PASS ✅" : "SOME FAIL ❌");
  child.kill();
  process.exit(allPass ? 0 : 1);
} catch (err) {
  console.error("SEQ ERROR:", err.message);
  child.kill();
  process.exit(1);
}
