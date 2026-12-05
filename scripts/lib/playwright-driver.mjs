import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runSession } from "./browser-session.mjs";
import { browserCause } from "./browser-cause.mjs";
import { browserBlocks, until } from "./wait.mjs";

const repository = fileURLToPath(new URL("../..", import.meta.url));
export const BROWSER_ROOT = process.env.ZDB_BROWSER_ROOT || join(repository, "data", "browser-root");
const GM_STORE = "/config/.gm/browser-identity/github.com_anentrypoint_zellous-discord/.gm/browser-lease/session/profile/Default/Local Storage";
const LIBRARY = "/config/workspace/node_modules/playwright/index.mjs";
const VERBS = new Set(["url", "eval", "wait", "type", "press", "screenshot", "timeout"]);
const GONE = /Target page, context or browser has been closed|Browser has been closed|browser has disconnected|Target crashed/i;
const CLOSE_MS = 30000;
const nl = String.fromCharCode(10);

export function parseBlock(raw) {
  const steps = [];
  let timeoutMs = null;
  for (const line of raw.split(nl)) {
    if (!line) continue;
    const at = line.indexOf("=");
    const verb = line.slice(0, at);
    if (at < 1 || !VERBS.has(verb)) throw new Error("unknown browser step: " + line.slice(0, 60));
    if (verb === "timeout") timeoutMs ??= Number(line.slice(at + 1));
    else steps.push({ verb, value: line.slice(at + 1) });
  }
  return { timeoutMs, steps };
}

async function perform(page, step, remaining) {
  if (step.verb === "url") await page.goto(step.value, { waitUntil: "load", timeout: remaining });
  else if (step.verb === "eval") return { op: "eval", value: await page.evaluate(step.value) };
  else if (step.verb === "wait") await page.waitForTimeout(Number(step.value));
  else if (step.verb === "type") await page.keyboard.type(step.value);
  else if (step.verb === "press") await page.keyboard.press(step.value);
  else {
    mkdirSync(dirname(step.value), { recursive: true });
    await page.screenshot({ path: step.value, timeout: remaining });
  }
  return null;
}

function within(promise, ms, message) {
  let timer;
  return Promise.race([promise, new Promise(function(_, reject) { timer = setTimeout(function() { reject(new Error(message)); }, ms); })]).finally(function() { clearTimeout(timer); });
}

export function createDriver(open) {
  let session = null;
  const drop = async function() {
    if (!session) return;
    const closing = session;
    session = null;
    await within(Promise.resolve(closing.close()), CLOSE_MS, "browser did not close in " + String(CLOSE_MS) + " ms");
  };
  return {
    browser_reset: async function() {
      try { await drop(); } catch (error) { return { ok: false, error: String(error.message || error) }; }
      return { ok: true };
    },
    browser: async function(request) {
      const began = Date.now();
      const steps = [];
      const pages = [];
      const told = function() { return session ? session.events.splice(0).slice(0, 6) : []; };
      try { session ??= await open(); } catch (error) { return { error: "browser launch failed: " + String(error.message || error).slice(0, 400) }; }
      try {
        const block = parseBlock(request.raw_body);
        const budget = block.timeoutMs ?? request.timeout_seconds * 1000;
        for (const step of block.steps) {
          const remaining = Math.max(1, budget - (Date.now() - began));
          const page = await within(perform(session.page, step, remaining), remaining, "browser block timed out after " + String(budget) + " ms");
          if (page) pages.push(page);
          steps.push({ action: step.verb });
        }
        return { ok: true, exit_code: 0, duration_ms: Date.now() - began, steps, pages, console_events: told() };
      } catch (error) {
        const message = String(error.message || error);
        const lost = session.gone() || GONE.test(message);
        const part = { error: message.slice(0, 1200), duration_ms: Date.now() - began, steps, pages, console_events: told() };
        if (lost) { await drop().catch(function() {}); return part; }
        return { ...part, ok: false, exit_code: 1 };
      }
    }
  };
}

export function seedRoot(root, source = GM_STORE) {
  const store = join(root, "Default", "Local Storage");
  if (existsSync(store) || !existsSync(source)) return false;
  mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
  cpSync(source, store, { recursive: true });
  return true;
}

export async function openChromium(say = console.log, root = BROWSER_ROOT) {
  const { chromium } = await import(process.env.ZDB_PLAYWRIGHT || LIBRARY);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (seedRoot(root)) say("BROWSER_ROOT seeded from the earlier witness profile");
  const scratch = root + "-tmp";
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(root, { executablePath: process.env.CHROME_EXE || "/usr/bin/chromium", headless: true, viewport: { width: 1280, height: 800 }, args: ["--no-sandbox", "--mute-audio"], env: { ...process.env, TMPDIR: scratch }, timeout: 90000 });
  const page = context.pages()[0] ?? await context.newPage();
  const events = [];
  let gone = false;
  const note = function(text) { if (events.length < 200) events.push({ text: String(text).slice(0, 300) }); };
  context.on("close", function() { gone = true; });
  page.on("crash", function() { gone = true; });
  page.on("console", function(message) { if (message.type() === "error" || message.text().includes("[zellous boot]")) note(message.text()); });
  page.on("pageerror", function(error) { note(error.message); });
  say("BROWSER_DRIVER playwright chromium=" + String(context.browser()?.version() ?? "") + " root=" + root);
  return { page, events, gone: function() { return gone; }, close: async function() { try { await context.close(); } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }); } } };
}

function fake(behave) {
  const log = [];
  let closed = 0;
  let lost = false;
  const page = {
    goto: async function(url) { log.push("goto " + url); },
    evaluate: async function(code) { log.push("eval " + code); return behave(code, function() { lost = true; }); },
    waitForTimeout: async function(ms) { log.push("wait " + ms); },
    keyboard: { type: async function(text) { log.push("type " + text); }, press: async function(key) { log.push("press " + key); } },
    screenshot: async function() { log.push("shot"); }
  };
  return { log, closes: function() { return closed; }, open: async function() { return { page, events: [{ text: "boot" }], gone: function() { return lost; }, close: async function() { closed += 1; } }; } };
}

async function selfTest() {
  assert.deepEqual(parseBlock("timeout=5000" + nl + "url=https://a/?x=1" + nl + "eval=a===1"), { timeoutMs: 5000, steps: [{ verb: "url", value: "https://a/?x=1" }, { verb: "eval", value: "a===1" }] });
  assert.throws(function() { parseBlock("click=#a"); }, /unknown browser step/);
  assert.throws(function() { parseBlock("document.title"); }, /unknown browser step/);
  const plain = fake(function(code) { return code.includes("zdbWait") ? JSON.stringify({ zdbWait: "x", ok: true }) : "value " + code; });
  const driver = createDriver(plain.open);
  const part = await driver.browser({ raw_body: ["url=https://a/", "eval=one", "type=hello", "press=Enter", "wait=5", "screenshot=none.png"].join(nl), timeout_seconds: 5 });
  assert.deepEqual([part.ok, part.exit_code, part.pages, part.steps.map(function(step) { return step.action; })], [true, 0, [{ op: "eval", value: "value one" }], ["url", "eval", "type", "press", "wait", "screenshot"]]);
  assert.deepEqual(plain.log, ["goto https://a/", "eval one", "type hello", "press Enter", "wait 5", "shot"]);
  assert.deepEqual(await driver.browser_reset(), { ok: true });
  assert.equal(plain.closes(), 1);
  const run = await runSession(createDriver(plain.open), ["eval=two"], browserBlocks("url=https://app/" + nl + until("ready", "true", 9000)).map(function(raw) { return { raw: "timeout=5000" + nl + raw, budget: 5000, continues: null, waits: null }; }), true);
  assert.deepEqual(run.evalValues, ["value two"]);
  const threw = createDriver(fake(function() { throw new Error("page.evaluate: Error: wait not met"); }).open);
  const refused = await threw.browser({ raw_body: "eval=a", timeout_seconds: 5 });
  assert.equal(refused.ok, false);
  const page = await runSession(threw, ["eval=a"], [], true);
  assert.equal(browserCause(page.failed).harness, false, "a failed page check counts against the page");
  const dead = createDriver(fake(function(_code, die) { die(); throw new Error("page.evaluate: Target crashed"); }).open);
  const lost = await runSession(dead, ["eval=a"], [], true);
  assert.match(browserCause(lost.failed).cause, /driver not answering: no result for step0/);
  const unlaunched = await runSession(createDriver(async function() { throw new Error("no chromium"); }), ["eval=a"], [], true);
  assert.ok(browserCause(unlaunched.failed).harness, "a browser that does not start is not the page's failure");
  const hung = createDriver(fake(function() { return new Promise(function() {}); }).open);
  const slow = await hung.browser({ raw_body: "timeout=30" + nl + "eval=a", timeout_seconds: 5 });
  assert.match(slow.error, /timed out after 30 ms/);
  console.log("PLAYWRIGHT_DRIVER_SELF_TEST_PASS cases=11");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await selfTest();
}
