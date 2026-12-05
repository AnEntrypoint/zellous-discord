import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { redeployedAround, browserCause } from "./lib/browser-cause.mjs";
import { recordRun } from "./lib/live-page.mjs";
import { APP_READY, bodyBudgetMs, browserBlocks, guardMs, until } from "./lib/wait.mjs";

const gmServer = process.env.GM_MCP_SERVER || "/config/.gm-tools/gm-mcp-server.mjs";
const repository = fileURLToPath(new URL("..", import.meta.url));
const browserCwd = process.env.GM_BROWSER_CWD || repository.replace(/\/$/, "");
const nl = String.fromCharCode(10);
const replyCap = 2000000;
const browserLog = process.env.GM_BROWSER_LOG || "/config/.gm/browser-identity/github.com_anentrypoint_zellous-discord/.gm/exec-spool/.watcher.log";

function logSize() {
  try { return statSync(browserLog).size; } catch { return 0; }
}

function logSince(offset) {
  const size = logSize();
  const from = size < offset ? 0 : offset;
  if (size <= from) return "";
  const buffer = Buffer.alloc(size - from);
  const handle = openSync(browserLog, "r");
  try { readSync(handle, buffer, 0, buffer.length, from); } finally { closeSync(handle); }
  return buffer.toString("utf8");
}
const APP_URL = "https://anentrypoint.github.io/zellous/nostr-chat/";

function warmBody() {
  return ["url=" + APP_URL, until("app ready", APP_READY, 9000)].join(nl);
}

function budgeted(body) {
  const budget = bodyBudgetMs(body);
  return { raw: "timeout=" + String(budget) + nl + body, budget };
}

function browserCode(bodies, warm, owners) {
  const calls = bodies.map(function(item, index) {
    return [
      "const part" + String(index) + " = await gm.browser({raw_body:" + JSON.stringify(item.raw) + ",max_chars:" + String(replyCap) + ",full_response:true,timeout_seconds:" + String(Math.ceil(item.budget / 1000) + 30) + "});",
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
    warm.map(function(item, index) { return "const warm" + String(index) + " = await gm.browser({raw_body:" + JSON.stringify(item.raw) + ",full_response:true,timeout_seconds:" + String(Math.ceil(item.budget / 1000) + 30) + "});" + nl + "if (!warm" + String(index) + ".ok) throw new Error('browser warmup failed: ' + String(warm" + String(index) + ".error) + ' console=' + JSON.stringify((warm" + String(index) + ".console_events || []).map(function(event) { return String(event.text); }).filter(function(text) { return text.indexOf('[zellous boot]') >= 0; }).slice(0, 3).map(function(text) { return text.slice(0, 200); })));"; }).join(nl),
    calls.join(nl),
    "const isWait = function(page) { return String(page.value).startsWith('{\"zdbWait'); };",
    "const evals = function(part) { return (Array.isArray(part.pages) ? part.pages : []).filter(function(page) { return page.op === 'eval' && !isWait(page); }).map(function(page) { return page.value; }); };",
    "const waitsOf = function(part) { return (Array.isArray(part.pages) ? part.pages : []).filter(function(page) { return page.op === 'eval' && isWait(page); }).map(function(page) { return page.value; }); };",
    "const stepsOf = function(part) { return Array.isArray(part.steps) ? part.steps.map(function(step) { return step.action; }) : []; };",
    "const owners = " + JSON.stringify(owners) + ";",
    "const perBody = function(read) { return Array.from({length: owners[owners.length - 1] + 1}, function(_, body) { return [].concat(...parts.filter(function(_part, index) { return owners[index] === body; }).map(read)); }); };",
    "const evalValuesByBody = perBody(evals);",
    "const stepsByBody = perBody(stepsOf);",
    "const last = parts[parts.length - 1];",
    "result = {ok:last.ok,exitCode:last.exit_code,evalValues:[].concat(...evalValuesByBody),evalValuesByBody,stepsByBody,firstEvalValues:evalValuesByBody[0],secondEvalValues:evalValuesByBody[1],firstSteps:stepsByBody[0],secondSteps:stepsByBody[1],steps:[].concat(...stepsByBody),waits:[].concat(...parts.map(waitsOf))};",
    "} finally {",
    "const endReset = await gm.browser_reset({});",
    "if (!endReset || endReset.ok !== true) throw new Error('browser close failed: ' + String(endReset && endReset.error));",
    "}",
    "return result;"
  ].join(nl);
}

async function dispatch(code, budget) {
  const child = spawn(process.execPath, [gmServer], { stdio: ["pipe", "pipe", "ignore"], cwd: browserCwd, env: { ...process.env, ...(process.env.ZDB_SHARED_TMP ? { TMPDIR: process.env.ZDB_SHARED_TMP } : {}), GM_MCP_POLL_TIMEOUT_CEILING_MS: String(budget + 60000) } });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  let gone = null;
  const fail = function(reason) {
    gone = reason;
    for (const waiter of pending.values()) waiter.reject(new Error(reason));
    pending.clear();
  };
  child.on("exit", function(code, signal) { fail("gm MCP server exited (code " + String(code) + " signal " + String(signal) + ")"); });
  child.on("error", function(error) { fail("gm MCP server failed to start: " + error.message); });
  child.stdin.on("error", function(error) { fail("gm MCP server stopped reading: " + error.message); });
  rl.on("line", function(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id && pending.has(message.id)) {
      pending.get(message.id).resolve(message);
      pending.delete(message.id);
    }
  });
  const request = function(id, method, params, limit) {
    return new Promise(function(resolve, reject) {
      if (gone) { reject(new Error(gone)); return; }
      const timer = setTimeout(function() { pending.delete(id); reject(new Error("gm MCP " + method + " gave no answer in " + String(limit) + "ms")); }, limit);
      pending.set(id, { resolve: function(message) { clearTimeout(timer); resolve(message); }, reject: function(error) { clearTimeout(timer); reject(error); } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + nl);
    });
  };
  try {
    const init = await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zdb-ui-witness", version: "1" } }, guardMs(5000));
    assert.ok(init.result, "gm MCP initialize failed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + nl);
    const reply = await request(2, "tools/call", { name: "gm_codemode", arguments: { code, cwd: browserCwd, parsed: true, timeout_seconds: Math.ceil((budget + 30000) / 1000) } }, budget + 60000);
    const text = (reply.result?.content ?? []).find(function(item) { return item.type === "text"; })?.text;
    assert.ok(text, "gm MCP returned no text");
    assert.ok(!text.startsWith("gm-mcp: gm_codemode code threw"), "gm codemode failed: " + text.slice(0, 1500));
    assert.ok(text.trimStart().startsWith("{"), "browser step failed: " + text.slice(0, 1500));
    return JSON.parse(text);
  } finally {
    child.removeAllListeners("exit");
    rl.close();
    child.kill("SIGTERM");
  }
}

const REDEPLOY_WAIT_MS = 90000;

async function pageModified() {
  try {
    return (await fetch("https://anentrypoint.github.io/zellous/nostr-chat/", { method: "HEAD", signal: AbortSignal.timeout(15000) })).headers.get("last-modified");
  } catch {
    return null;
  }
}

async function attempt(code, budget, readOnly) {
  for (let tries = 1; ; tries += 1) {
    const offset = logSize();
    const began = new Date().toISOString();
    try {
      const parsed = await dispatch(code, budget);
      recordRun("ok", "");
      return parsed;
    } catch (error) {
      const added = logSince(offset);
      const found = browserCause(error.message, added);
      console.log("BROWSER_CAUSE " + found.cause);
      console.log("BROWSER_LIFE dispatched=" + began + " failed=" + new Date().toISOString() + " " + added.split(nl).filter(function(line) { return line.includes("evt: browser-"); }).map(function(line) { return line.replace(/root=\S+ /, ""); }).join(" | "));
      if ((found.retry || (readOnly && found.retryReadOnly)) && tries === 1) { console.log("BROWSER_RETRY once: " + found.cause); continue; }
      const redeployed = readOnly && found.retryIfRedeployed && tries === 1 ? redeployedAround(await pageModified(), Date.now()) : null;
      if (redeployed !== null) {
        console.log("BROWSER_RETRY once in " + String(REDEPLOY_WAIT_MS / 1000) + " s: " + found.cause + ", and the page was redeployed " + String(redeployed) + " s before");
        await new Promise(function(resolve) { setTimeout(resolve, REDEPLOY_WAIT_MS); });
        continue;
      }
      recordRun(found.harness ? "harness" : "page", found.cause + ": " + String(error.message).slice(0, 300));
      throw error;
    }
  }
}

export function playwriter(...bodies) {
  return witnessRun(false, bodies);
}

export function playwriterReadOnly(...bodies) {
  return witnessRun(true, bodies);
}

async function witnessRun(readOnly, bodies) {
  const started = Date.now();
  const warm = browserBlocks(warmBody()).map(budgeted);
  const blocks = bodies.flatMap(function(body, index) { return browserBlocks(body).map(function(block) { return { owner: index, ...budgeted(block) }; }); });
  const budget = warm.concat(blocks).reduce(function(sum, item) { return sum + item.budget; }, 0);
  const code = browserCode(blocks, warm, blocks.map(function(item) { return item.owner; }));
  const parsed = await attempt(code, budget, readOnly);
  console.log("BROWSER_RUN took " + String(Date.now() - started) + "ms of " + String(budget) + "ms budget");
  for (const wait of parsed.waits ?? []) console.log("BROWSER_WAIT " + wait);
  assert.equal(parsed.ok, true, "playwriter browser step failed");
  assert.equal(parsed.exitCode, 0, "playwriter browser exit code");
  assert.ok(parsed.evalValues.length > 0, "playwriter returned no evidence");
  assert.ok(Array.isArray(parsed.firstSteps) && Array.isArray(parsed.secondSteps) && Array.isArray(parsed.steps), "playwriter returned no browser steps");
  return parsed;
}
