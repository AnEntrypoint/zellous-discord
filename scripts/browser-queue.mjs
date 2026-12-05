import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SECONDS = 780;

export function queueNumbers(sentAt, answeredAt, reply) {
  const began = Number(String(reply?.dispatch_id ?? "").split("-")[0]);
  const queued = reply?.ok === true && began >= sentAt ? Math.round((began - sentAt) / 1000) : null;
  return { ok: reply?.ok === true, queuedSeconds: queued, answeredSeconds: Math.round((answeredAt - sentAt) / 1000) };
}

function selfTest() {
  assert.deepEqual(queueNumbers(1000000, 1565000, { ok: true, dispatch_id: "1540000-1-a" }), { ok: true, queuedSeconds: 540, answeredSeconds: 565 });
  assert.deepEqual(queueNumbers(1000000, 1780000, { text: "timed out" }), { ok: false, queuedSeconds: null, answeredSeconds: 780 });
  assert.equal(queueNumbers(1000000, 1001000, { ok: true }).queuedSeconds, null);
  console.log("BROWSER_QUEUE_SELF_TEST_PASS cases=3");
}

async function probe() {
  const server = process.env.GM_MCP_SERVER || "/config/.gm-tools/gm-mcp-server.mjs";
  const cwd = process.env.GM_BROWSER_CWD || fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  const child = spawn(process.execPath, [server], { stdio: ["pipe", "pipe", "ignore"], cwd, env: { ...process.env, GM_MCP_POLL_TIMEOUT_CEILING_MS: String((SECONDS + 60) * 1000) } });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on("line", function(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    waiting.get(message.id)?.(message);
  });
  const request = function(id, method, params, seconds) {
    return new Promise(function(resolve) {
      const timer = setTimeout(function() { resolve(null); }, seconds * 1000);
      waiting.set(id, function(message) { clearTimeout(timer); resolve(message); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  };
  try {
    assert.ok((await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zdb-queue-probe", version: "1" } }, 120))?.result, "gm MCP initialize failed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const code = "return await gm.browser_reset(" + JSON.stringify({ session_id: "zdb-queue-" + randomUUID(), timeout_seconds: SECONDS }) + ")";
    const sentAt = Date.now();
    const answer = await request(2, "tools/call", { name: "gm_codemode", arguments: { code, cwd, parsed: true, timeout_seconds: SECONDS + 30 } }, SECONDS + 60);
    let reply = null;
    try { reply = JSON.parse(answer.result.content.find(function(item) { return item.type === "text"; }).text); } catch { reply = null; }
    console.log("BROWSER_QUEUE sent=" + new Date(sentAt).toISOString() + " " + JSON.stringify(queueNumbers(sentAt, Date.now(), reply)));
  } finally { child.kill("SIGTERM"); }
}

if (process.argv.includes("--self-test")) selfTest();
else {
  await probe();
  process.exit(0);
}
