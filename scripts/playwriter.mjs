import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const gmServer = process.env.GM_MCP_SERVER || "/config/.gm-tools/gm-mcp-server.mjs";
const browserCwd = process.env.GM_BROWSER_CWD || "/config/workspace/hyperagent";
const nl = String.fromCharCode(10);
const replyCap = 2000000;
const warmBody = ["url=https://anentrypoint.github.io/zellous/nostr-chat/", "wait=9000"].join(nl);

function browserCode(bodies) {
  const calls = bodies.map(function(body, index) {
    return [
      "const part" + String(index) + " = await gm.browser({raw_body:" + JSON.stringify(body) + ",max_chars:" + String(replyCap) + ",full_response:true});",
      "if (typeof part" + String(index) + " === 'string') throw new Error('browser steps " + String(index) + " returned text, not an object (reply cut at the character cap?): ' + part" + String(index) + ".slice(0, 600));",
      "if (!part" + String(index) + ".ok || part" + String(index) + ".exit_code !== 0) throw new Error('browser steps " + String(index) + " failed: exit_code=' + String(part" + String(index) + ".exit_code) + ' error=' + String(part" + String(index) + ".error) + ' detail=' + JSON.stringify(part" + String(index) + ", function(key, value) { return typeof value === 'string' && value.length > 400 ? value.slice(0, 400) : value; }).slice(0, 1800));",
      "parts.push(part" + String(index) + ");"
    ].join(nl);
  });
  return [
    "const startReset = await gm.browser_reset({});",
    "if (!startReset || startReset.ok !== true) throw new Error('browser start reset failed: ' + String(startReset && startReset.error));",
    "let result;",
    "const parts = [];",
    "try {",
    "const warm = await gm.browser({raw_body:" + JSON.stringify(warmBody) + "});",
    "if (!warm.ok) throw new Error('browser warmup failed: ' + String(warm.error));",
    calls.join(nl),
    "const evals = function(part) { return (Array.isArray(part.pages) ? part.pages : []).filter(function(page) { return page.op === 'eval'; }).map(function(page) { return page.value; }); };",
    "const stepsOf = function(part) { return Array.isArray(part.steps) ? part.steps.map(function(step) { return step.action; }) : []; };",
    "const evalValuesByBody = parts.map(evals);",
    "const stepsByBody = parts.map(stepsOf);",
    "const last = parts[parts.length - 1];",
    "result = {ok:last.ok,exitCode:last.exit_code,evalValues:[].concat(...evalValuesByBody),evalValuesByBody,stepsByBody,firstEvalValues:evalValuesByBody[0],secondEvalValues:evalValuesByBody[1],firstSteps:stepsByBody[0],secondSteps:stepsByBody[1],steps:[].concat(...stepsByBody)};",
    "} finally {",
    "const endReset = await gm.browser_reset({});",
    "if (!endReset || endReset.ok !== true) throw new Error('browser close failed: ' + String(endReset && endReset.error));",
    "}",
    "return result;"
  ].join(nl);
}

async function dispatch(code) {
  const child = spawn(process.execPath, [gmServer], { stdio: ["pipe", "pipe", "ignore"], cwd: browserCwd });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on("line", function(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const request = function(id, method, params) {
    return new Promise(function(resolve, reject) {
      const timer = setTimeout(function() { reject(new Error("gm MCP request timed out")); }, 180000);
      pending.set(id, function(message) { clearTimeout(timer); resolve(message); });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + nl);
    });
  };
  try {
    const init = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zdb-ui-witness", version: "1" } });
    assert.ok(init.result, "gm MCP initialize failed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + nl);
    const reply = await request(2, "tools/call", { name: "gm_codemode", arguments: { code, cwd: browserCwd, parsed: true, timeout_seconds: 180 } });
    const text = (reply.result?.content ?? []).find(function(item) { return item.type === "text"; })?.text;
    assert.ok(text, "gm MCP returned no text");
    assert.ok(!text.startsWith("gm-mcp: gm_codemode code threw"), "gm codemode failed: " + text.slice(0, 800));
    return JSON.parse(text);
  } finally {
    rl.close();
    child.kill("SIGTERM");
  }
}

export async function playwriter(...bodies) {
  const parsed = await dispatch(browserCode(bodies));
  assert.equal(parsed.ok, true, "playwriter browser step failed");
  assert.equal(parsed.exitCode, 0, "playwriter browser exit code");
  assert.ok(parsed.evalValues.length > 0, "playwriter returned no evidence");
  assert.ok(Array.isArray(parsed.firstSteps) && Array.isArray(parsed.secondSteps) && Array.isArray(parsed.steps), "playwriter returned no browser steps");
  return parsed;
}
