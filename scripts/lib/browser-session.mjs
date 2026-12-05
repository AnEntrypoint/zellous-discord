import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { BROWSER_BLOCK_CEILING_MS, bodyBudgetMs, browserBlocks, stated, until } from "./wait.mjs";

export const BROWSER_MAX_AGE_MS = 270000;
export const BROWSER_RELAUNCH_MS = 200000;
export const BROWSER_MOST_RELAUNCHES = 8;
const nl = String.fromCharCode(10);
const replyCap = 2000000;
const MARK = /zdbWaitId=(\d+) zdbSlice=(\d+)/;
const STATE = /zdbState:([a-z]+)/;

export function budgeted(body) {
  const budget = bodyBudgetMs(body);
  const lines = body.split(nl);
  const opening = MARK.exec(lines[0]);
  const closing = MARK.exec(lines.at(-1));
  return { raw: "timeout=" + String(budget) + nl + body, budget, continues: lines.length === 1 && opening && Number(opening[2]) > 0 ? opening[1] : null, waits: closing ? closing[1] : null };
}

export function writes(raw) {
  return /(^|\n)(type|press)=|zdbPost/.test(raw);
}

export function stateUpdates(raw) {
  const slots = new Map();
  for (const line of raw.split(nl)) {
    const found = STATE.exec(line);
    if (!found) continue;
    const wait = MARK.exec(line);
    if (wait && Number(wait[2]) > 0) continue;
    const slot = slots.get(found[1]) ?? { slot: found[1], replace: false, lines: [] };
    slot.replace = slot.replace || !wait;
    slot.lines.push(line);
    slots.set(found[1], slot);
  }
  return [...slots.values()];
}

function entry(name, item, index, readOnly) {
  return { name: name + String(index), raw: item.raw, timeout: Math.ceil(item.budget / 1000) + 30, continues: item.continues, waits: item.waits, writes: !readOnly && writes(item.raw), state: name === "warm" ? [] : stateUpdates(item.raw) };
}

function isWait(page) {
  return String(page.value).startsWith('{"zdbWait');
}

function pagesOf(part) {
  return Array.isArray(part.pages) ? part.pages : [];
}

function evalsOf(part) {
  return pagesOf(part).filter(function(page) { return page.op === "eval" && !isWait(page); }).map(function(page) { return page.value; });
}

function waitsOf(part) {
  return pagesOf(part).filter(function(page) { return page.op === "eval" && isWait(page); }).map(function(page) { return page.value; });
}

function actionsOf(part) {
  return Array.isArray(part.steps) ? part.steps.map(function(step) { return step.action; }) : [];
}

function stepFailure(name, part) {
  if (part.ok === undefined) return "browser driver gave no result for " + name + ": " + JSON.stringify(part).slice(0, 600);
  if (name.startsWith("warm")) return "browser warmup failed: " + String(part.error) + " console=" + JSON.stringify((part.console_events || []).slice(0, 6).map(function(event) { return String(event.text || event.message || "").slice(0, 300); }));
  return "browser steps " + name.slice(4) + " failed: exit_code=" + String(part.exit_code) + " error=" + String(part.error) + " detail=" + JSON.stringify(part, function(key, value) { return typeof value === "string" && value.length > 400 ? value.slice(0, 400) : value; }).slice(0, 1200);
}

export async function runSession(gm, bodies, warmBlocks, readOnly, options = {}) {
  const now = options.now ?? Date.now;
  const say = options.say ?? function() {};
  const blocks = bodies.flatMap(function(body, owner) { return browserBlocks(body).map(function(block) { return { owner, ...budgeted(block) }; }); });
  const owners = blocks.map(function(item) { return item.owner; });
  const warm = warmBlocks.map(function(item, index) { return entry("warm", item, index, true); });
  const list = blocks.map(function(item, index) { return entry("step", item, index, readOnly); });
  const parts = [];
  const timings = [];
  const ages = [];
  const state = {};
  let met = {};
  let openedAt = null;
  let longest = 0;
  let ran = 0;
  let skipped = 0;
  const seconds = function(ms) { return String(Math.round(ms / 1000)) + "s"; };
  const age = function() { return now() - openedAt; };
  const reset = async function(what) {
    const done = await gm.browser_reset();
    if (!done || done.ok === undefined) throw new Error("browser driver gave no result for the " + what + " reset: " + JSON.stringify(done ?? null).slice(0, 600));
    if (done.ok !== true) throw new Error("browser " + what + " reset failed: " + String(done.error));
  };
  const send = async function(item) {
    const startedAt = now();
    const timing = { browser: ages.length + 1, step: item.name, startedAtMs: age(), tookMs: null, engineMs: null };
    timings.push(timing);
    const label = "browser=" + String(timing.browser) + " " + item.name + " at=" + seconds(timing.startedAtMs);
    say("BROWSER_STEP_START " + label);
    let part;
    try {
      part = await gm.browser({ raw_body: item.raw, max_chars: replyCap, full_response: true, timeout_seconds: item.timeout });
    } finally {
      timing.tookMs = now() - startedAt;
      timing.engineMs = part ? Number(part.duration_ms) || 0 : null;
      longest = Math.max(longest, timing.tookMs);
      say("BROWSER_STEP " + label + " took=" + seconds(timing.tookMs) + " engine=" + (timing.engineMs === null ? "none" : seconds(timing.engineMs)));
    }
    if (typeof part !== "object" || part === null) throw new Error("browser " + item.name + " returned text, not an object (reply cut at the character cap?): " + String(part).slice(0, 600));
    if (!part.ok || (part.exit_code !== undefined && part.exit_code !== 0)) throw new Error(stepFailure(item.name, part));
    if (item.waits) met[item.waits] = waitsOf(part).length > 0 && JSON.parse(waitsOf(part).at(-1)).ok === true;
    return part;
  };
  const open = async function() {
    await reset("start");
    openedAt = now();
    ran = 0;
    met = {};
    for (const item of warm) {
      if (item.continues && met[item.continues]) skipped += 1;
      else await send(item);
    }
    const lines = Object.values(state).flat();
    if (lines.length) await send({ name: "restore", raw: ["timeout=" + String(BROWSER_BLOCK_CEILING_MS)].concat(lines).join(nl), timeout: Math.ceil(BROWSER_BLOCK_CEILING_MS / 1000) + 30, waits: null });
  };
  const close = async function() {
    if (openedAt === null) return;
    const lived = age();
    ages.push(lived);
    openedAt = null;
    say("BROWSER_AGE browser=" + String(ages.length) + " " + seconds(lived) + " limit=" + seconds(BROWSER_MAX_AGE_MS));
    await reset("close");
  };
  let result;
  try {
    await open();
    for (const item of list) {
      if (item.continues && met[item.continues]) {
        parts.push({ skipped: true, pages: [], steps: [] });
        skipped += 1;
        continue;
      }
      while (ran > 0 ? age() + longest > BROWSER_RELAUNCH_MS : age() > BROWSER_RELAUNCH_MS) {
        if (ages.length >= BROWSER_MOST_RELAUNCHES) throw new Error("no step fits a browser at this load: relaunched " + String(ages.length) + " times");
        const kept = met;
        await close();
        await open();
        met = Object.assign(kept, met);
      }
      if (item.writes && age() > BROWSER_RELAUNCH_MS) throw new Error("browser session too old to post: " + String(age()) + "ms");
      parts.push(await send(item));
      ran += 1;
      for (const update of item.state) state[update.slot] = update.replace ? update.lines : (state[update.slot] || []).concat(update.lines);
    }
    const perBody = function(read) { return Array.from({ length: owners.at(-1) + 1 }, function(_, body) { return parts.filter(function(_part, index) { return owners[index] === body; }).flatMap(read); }); };
    const evalValuesByBody = perBody(evalsOf);
    const stepsByBody = perBody(actionsOf);
    const last = parts.filter(function(part) { return !part.skipped; }).at(-1);
    result = { ok: last.ok, exitCode: last.exit_code, evalValues: evalValuesByBody.flat(), evalValuesByBody, stepsByBody, firstEvalValues: evalValuesByBody[0], secondEvalValues: evalValuesByBody[1], firstSteps: stepsByBody[0], secondSteps: stepsByBody[1], steps: stepsByBody.flat(), waits: parts.flatMap(waitsOf) };
  } catch (error) {
    result = { failed: String(error && error.message || error) };
  } finally {
    await close().catch(function(error) { result = { failed: result?.failed ?? String(error.message || error) }; });
  }
  return Object.assign(result, { ages, timings, skipped });
}

async function drive(bodies, readOnly, answer, callMs) {
  const warm = browserBlocks("url=https://app/" + nl + until("app ready", "true", 9000, { guard: 200000 })).map(budgeted);
  const sent = [];
  const said = [];
  let resets = 0;
  let clock = 0;
  const gm = {
    browser_reset: async function() { resets += 1; return { ok: true }; },
    browser: async function(request) { sent.push(request.raw_body); clock += callMs; return answer(request.raw_body); }
  };
  const result = await runSession(gm, bodies, warm, readOnly, { now: function() { return clock; }, say: function(line) { said.push({ line, sent: sent.length }); } });
  return { result, sent, said, resets: () => resets };
}

async function selfTest() {
  const answered = function(met) { return function(raw) { const pages = []; for (const line of raw.split(nl)) { if (line.includes("zdbWaitId=")) pages.push({ op: "eval", value: JSON.stringify({ zdbWait: "w", ok: met }) }); else if (line.startsWith("eval=")) pages.push({ op: "eval", value: line.slice(5) }); } return { ok: true, exit_code: 0, pages, steps: [{ action: "eval" }] }; }; };
  const body = ["eval=one", until("row", "true", 9000, { guard: 200000, soft: true }), "eval=two"].join(nl);
  const quick = await drive([body, "eval=three"], true, answered(true), 1000);
  assert.equal(quick.sent.length, 4, "slices after a met wait are not sent: warm, first slice, two, three");
  assert.deepEqual(quick.result.evalValuesByBody, [["one", "two"], ["three"]]);
  assert.equal(quick.result.skipped, 4);
  assert.deepEqual(quick.result.ages, [4000]);
  const slow = await drive([body], true, answered(false), 1000);
  assert.equal(slow.sent.length, 7, "an unmet wait keeps every slice");
  const steps = [[stated("server", "eval=join"), until("listed", "true", 9000, { guard: 40000, state: "server" })].join(nl), [stated("view", "eval=open-a"), until("a", "true", 9000, { guard: 40000, state: "view" })].join(nl), [stated("view", "eval=open-b"), until("b", "true", 9000, { guard: 40000, state: "view" })].join(nl), "eval=read"];
  const clocked = await drive(steps, true, answered(true), 47000);
  assert.ok(clocked.result.ages.length > 1, "a slow host gets more than one browser");
  assert.ok(clocked.result.ages.every(function(age) { return age <= BROWSER_MAX_AGE_MS; }), "no browser is over the limit: " + clocked.result.ages.join(" "));
  assert.deepEqual(clocked.result.evalValuesByBody.map(function(values) { return values.at(-1); }), ["/*zdbState:server*/join", "/*zdbState:view*/open-a", "/*zdbState:view*/open-b", "read"], "restored steps add no values");
  const restores = clocked.sent.filter(function(raw) { return raw.includes("zdbState") && raw.includes("join") && raw.includes("open-"); });
  assert.ok(restores.length > 0 && !restores.at(-1).includes("open-a"), "a restore replays the latest view only");
  assert.equal(clocked.resets(), 2 * clocked.result.ages.length, "each browser is opened and closed");
  assert.ok(clocked.result.timings.every(function(timing) { return timing.tookMs === 47000 && timing.startedAtMs <= BROWSER_RELAUNCH_MS; }), "every step is timed and none starts late");
  const posting = await drive([steps[0], steps[1], ["type=x", until("sent", "true", 9000, { guard: 40000 })].join(nl)], false, answered(true), 60000);
  assert.ok(posting.result.ages.length > 1 && posting.sent.filter(function(raw) { return raw.includes("type=x"); }).length === 1, "a post is typed once and never replayed");
  const hopeless = await drive(["eval=a", "eval=b"], true, answered(true), 210000);
  assert.match(String(hopeless.result.failed), /no step fits/);
  assert.ok(hopeless.result.timings.length > 0, "ages are reported when it gives up");
  const broken = await drive(["eval=a"], true, function(raw) { return raw.includes("eval=a") ? { ok: false, error: "fetch failed" } : answered(true)(raw); }, 1000);
  assert.match(String(broken.result.failed), /browser steps 0 failed/);
  assert.deepEqual(broken.result.ages, [2000]);
  const live = await drive(["eval=a"], true, answered(true), 5000);
  assert.ok(live.said.some(function(item) { return item.line.startsWith("BROWSER_STEP_START browser=1 step0") && item.sent === 1; }), "a step is printed before it is sent");
  assert.ok(live.said.some(function(item) { return item.line.startsWith("BROWSER_STEP browser=1 step0 ") && item.line.includes("took=5s"); }));
  const silent = await drive(["eval=a"], true, function(raw) { return raw.includes("eval=a") ? { status: "timed_out" } : answered(true)(raw); }, 1000);
  assert.match(String(silent.result.failed), /driver gave no result for step0/);
  assert.ok(writes("press=Enter") && writes("eval=/*zdbPost*/1") && !writes("eval=1"));
  const mute = { browser_reset: async function() { return { text: "timed out" }; }, browser: async function() { throw new Error("no browser after a silent reset"); } };
  const unopened = await runSession(mute, ["eval=a"], [], true).catch(function(error) { return { failed: error.message }; });
  assert.match(String(unopened.failed), /driver gave no result for the start reset/);
  console.log("BROWSER_SESSION_SELF_TEST_PASS cases=18");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await selfTest();
