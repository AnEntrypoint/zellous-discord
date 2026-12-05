import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { redeployedAround, browserCause } from "./lib/browser-cause.mjs";
import { recordRun } from "./lib/live-page.mjs";
import { APP_READY, browserBlocks, guardMs, until } from "./lib/wait.mjs";
import { BROWSER_MAX_AGE_MS, budgeted, runSession } from "./lib/browser-session.mjs";
import { createDriver, openChromium } from "./lib/playwright-driver.mjs";

const gmServer = process.env.GM_MCP_SERVER || "/config/.gm-tools/gm-mcp-server.mjs";
const repository = fileURLToPath(new URL("..", import.meta.url));
const browserCwd = process.env.GM_BROWSER_CWD || repository.replace(/\/$/, "");
const nl = String.fromCharCode(10);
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
const CALL_CEILING_MS = 600000;
const RESET_SECONDS = 480;
const REPLY_CAP = 2000000;
const APP_URL = "https://anentrypoint.github.io/zellous/nostr-chat/";

function warmBody() {
  return ["url=" + APP_URL, until("app ready", APP_READY, 9000)].join(nl);
}

async function dispatch(bodies, warm, readOnly) {
  const child = spawn(process.execPath, [gmServer], { stdio: ["pipe", "pipe", "ignore"], cwd: browserCwd, env: { ...process.env, ...(process.env.ZDB_SHARED_TMP ? { TMPDIR: process.env.ZDB_SHARED_TMP } : {}), GM_MCP_POLL_TIMEOUT_CEILING_MS: String(CALL_CEILING_MS) } });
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
  let sequence = 0;
  const request = function(method, params, limit) {
    sequence += 1;
    const id = sequence;
    return new Promise(function(resolve, reject) {
      if (gone) { reject(new Error(gone)); return; }
      const timer = setTimeout(function() { pending.delete(id); reject(new Error("gm MCP " + method + " gave no answer in " + String(limit) + "ms")); }, limit);
      pending.set(id, { resolve: function(message) { clearTimeout(timer); resolve(message); }, reject: function(error) { clearTimeout(timer); reject(error); } });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + nl);
    });
  };
  const session = "zdb-ui-" + randomUUID();
  const call = async function(verb, body, timeoutSeconds) {
    const code = "const reply = await gm." + verb + "(" + JSON.stringify({ ...body, session_id: session, timeout_seconds: timeoutSeconds }) + "); if (!reply || typeof reply !== 'object') return {text: String(reply).slice(0, 600)}; return {ok: reply.ok, exit_code: reply.exit_code, error: reply.error, status: reply.status, task_id: reply.task_id, duration_ms: reply.duration_ms, console_events: (reply.console_events || []).slice(0, 6), steps: (reply.steps || []).map(function(step) { return {action: step.action}; }), pages: (reply.pages || []).map(function(page) { return {op: page.op, value: page.value}; })};";
    const reply = await request("tools/call", { name: "gm_codemode", arguments: { code, cwd: browserCwd, parsed: true, max_chars: REPLY_CAP, timeout_seconds: timeoutSeconds + 30 } }, (timeoutSeconds + 90) * 1000);
    const text = (reply.result?.content ?? []).find(function(item) { return item.type === "text"; })?.text;
    assert.ok(text, "gm MCP returned no text");
    assert.ok(!text.startsWith("gm-mcp: gm_codemode code threw"), "gm codemode failed: " + text.slice(0, 1500));
    assert.ok(text.trimStart().startsWith("{"), "browser step failed: " + text.slice(0, 1500));
    return JSON.parse(text);
  };
  const gm = {
    browser_reset: function() { return call("browser_reset", {}, RESET_SECONDS); },
    browser: function(body) { return call("browser", { raw_body: body.raw_body, max_chars: body.max_chars, full_response: true }, body.timeout_seconds); }
  };
  try {
    const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "zdb-ui-witness", version: "1" } }, guardMs(5000));
    assert.ok(init.result, "gm MCP initialize failed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + nl);
    return await runSession(gm, bodies, warm, readOnly, { say: function(line) { console.log(line); } });
  } finally {
    child.removeAllListeners("exit");
    rl.close();
    child.kill("SIGTERM");
  }
}

const REDEPLOY_WAIT_MS = 90000;
export const DRIVER = process.env.ZDB_BROWSER_DRIVER || "playwright";

async function dispatchPlaywright(bodies, warm, readOnly) {
  const driver = createDriver(openChromium);
  try {
    return await runSession(driver, bodies, warm, readOnly, { say: function(line) { console.log(line); } });
  } finally {
    await driver.browser_reset();
  }
}

async function pageModified() {
  try {
    return (await fetch("https://anentrypoint.github.io/zellous/nostr-chat/", { method: "HEAD", signal: AbortSignal.timeout(15000) })).headers.get("last-modified");
  } catch {
    return null;
  }
}

function checkAges(parsed) {
  const seconds = function(ms) { return String(Math.round(ms / 1000)) + "s"; };
  const over = (parsed.ages ?? []).filter(function(age) { return age > BROWSER_MAX_AGE_MS; });
  if (over.length) throw new Error("a browser lived " + seconds(Math.max(...over)) + ", over the " + seconds(BROWSER_MAX_AGE_MS) + " limit");
}

async function attempt(bodies, warm, readOnly) {
  assert.ok(DRIVER === "playwright" || DRIVER === "gm", "ZDB_BROWSER_DRIVER must be playwright or gm");
  console.log("BROWSER_DRIVER " + DRIVER);
  for (let tries = 1; ; tries += 1) {
    const offset = DRIVER === "gm" ? logSize() : 0;
    const began = new Date().toISOString();
    try {
      const parsed = await (DRIVER === "gm" ? dispatch : dispatchPlaywright)(bodies, warm, readOnly);
      checkAges(parsed);
      if (parsed.failed) throw new Error(DRIVER + " browser failed: " + parsed.failed);
      recordRun("ok", "");
      return parsed;
    } catch (error) {
      const added = DRIVER === "gm" ? logSince(offset) : "";
      const found = browserCause(error.message, added);
      console.log("BROWSER_CAUSE " + found.cause);
      console.log("BROWSER_LIFE dispatched=" + began + " failed=" + new Date().toISOString() + " lived=" + String(Math.round((Date.now() - Date.parse(began)) / 1000)) + "s " + added.split(nl).filter(function(line) { return line.includes("evt: browser-"); }).map(function(line) { return line.replace(/root=\S+ /, ""); }).join(" | "));
      if (readOnly && (found.retry || found.retryReadOnly) && tries === 1) { console.log("BROWSER_RETRY once: " + found.cause); continue; }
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
  const parsed = await attempt(bodies, warm, readOnly);
  console.log("BROWSER_RUN took " + String(Date.now() - started) + "ms calls=" + String((parsed.timings ?? []).length) + " skipped=" + String(parsed.skipped));
  for (const wait of parsed.waits ?? []) console.log("BROWSER_WAIT " + wait);
  assert.equal(parsed.ok, true, "playwriter browser step failed");
  assert.equal(parsed.exitCode, 0, "playwriter browser exit code");
  assert.ok(parsed.evalValues.length > 0, "playwriter returned no evidence");
  assert.ok(Array.isArray(parsed.firstSteps) && (bodies.length < 2 || Array.isArray(parsed.secondSteps)) && Array.isArray(parsed.steps), "playwriter returned no browser steps");
  return parsed;
}
