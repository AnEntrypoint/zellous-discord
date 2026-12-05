import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { bodyBudgetMs, browserBlocks, until } from "./wait.mjs";

export const BROWSER_MAX_AGE_MS = 270000;
export const BROWSER_POST_BY_MS = 180000;
const nl = String.fromCharCode(10);
const replyCap = 2000000;
const MARK = /zdbWaitId=(\d+) zdbSlice=(\d+)/;

export function budgeted(body) {
  const budget = bodyBudgetMs(body);
  const lines = body.split(nl);
  const opening = MARK.exec(lines[0]);
  const closing = MARK.exec(lines.at(-1));
  return { raw: "timeout=" + String(budget) + nl + body, budget, continues: lines.length === 1 && opening && Number(opening[2]) > 0 ? opening[1] : null, waits: closing ? closing[1] : null };
}

function call(name, item, index, extra) {
  const failed = name === "warm"
    ? "'browser warmup failed: ' + String(part.error) + ' console=' + JSON.stringify((part.console_events || []).slice(0, 6).map(function(event) { return String(event.text || event.message || '').slice(0, 300); }))"
    : "'browser steps " + String(index) + " failed: exit_code=' + String(part.exit_code) + ' error=' + String(part.error) + ' detail=' + JSON.stringify(part, function(key, value) { return typeof value === 'string' && value.length > 400 ? value.slice(0, 400) : value; }).slice(0, 1200)";
  return [
    item.continues ? "if (met[" + item.continues + "]) { " + (name === "warm" ? "" : "parts.push({skipped:true,pages:[],steps:[]}); ") + "skipped += 1; } else {" : "{",
    extra,
    "const part = await gm.browser({raw_body:" + JSON.stringify(item.raw) + ",max_chars:" + String(replyCap) + ",full_response:true,timeout_seconds:" + String(Math.ceil(item.budget / 1000) + 30) + "});",
    "if (typeof part === 'string') throw new Error('browser " + name + " " + String(index) + " returned text, not an object (reply cut at the character cap?): ' + part.slice(0, 600));",
    "if (!part.ok || (part.exit_code !== undefined && part.exit_code !== 0)) throw new Error(" + failed + ");",
    "lap(part);",
    name === "warm" ? "" : "parts.push(part);",
    item.waits ? "met[" + item.waits + "] = waitsOf(part).length > 0 && JSON.parse(waitsOf(part).at(-1)).ok === true;" : "",
    "}"
  ].filter(Boolean).join(nl);
}

export function writes(raw) {
  return /(^|\n)(type|press)=|zdbPost/.test(raw);
}

export function browserCode(blocks, warm, owners, readOnly) {
  const young = readOnly ? "" : "if (Date.now() - openedAt > " + String(BROWSER_POST_BY_MS) + ") throw new Error('browser session too old to post: ' + String(Date.now() - openedAt) + 'ms');";
  return [
    "const startReset = await gm.browser_reset({});",
    "if (!startReset || startReset.ok !== true) throw new Error('browser start reset failed: ' + String(startReset && startReset.error));",
    "let result;",
    "const parts = [];",
    "const met = {};",
    "let skipped = 0;",
    "const isWait = function(page) { return String(page.value).startsWith('{\"zdbWait'); };",
    "const evals = function(part) { return (Array.isArray(part.pages) ? part.pages : []).filter(function(page) { return page.op === 'eval' && !isWait(page); }).map(function(page) { return page.value; }); };",
    "const waitsOf = function(part) { return (Array.isArray(part.pages) ? part.pages : []).filter(function(page) { return page.op === 'eval' && isWait(page); }).map(function(page) { return page.value; }); };",
    "const stepsOf = function(part) { return Array.isArray(part.steps) ? part.steps.map(function(step) { return step.action; }) : []; };",
    "const openedAt = Date.now();",
    "let lapAt = openedAt;",
    "const laps = [];",
    "const lap = function(part) { const now = Date.now(); laps.push([now - lapAt, Number(part && part.duration_ms) || 0]); lapAt = now; };",
    "try {",
    warm.map(function(item, index) { return call("warm", item, index, ""); }).join(nl),
    blocks.map(function(item, index) { return call("steps", item, index, writes(item.raw) ? young : ""); }).join(nl),
    "const owners = " + JSON.stringify(owners) + ";",
    "const perBody = function(read) { return Array.from({length: owners[owners.length - 1] + 1}, function(_, body) { return [].concat(...parts.filter(function(_part, index) { return owners[index] === body; }).map(read)); }); };",
    "const evalValuesByBody = perBody(evals);",
    "const stepsByBody = perBody(stepsOf);",
    "const last = parts.filter(function(part) { return !part.skipped; }).at(-1);",
    "result = {ok:last.ok,exitCode:last.exit_code,evalValues:[].concat(...evalValuesByBody),evalValuesByBody,stepsByBody,firstEvalValues:evalValuesByBody[0],secondEvalValues:evalValuesByBody[1],firstSteps:stepsByBody[0],secondSteps:stepsByBody[1],steps:[].concat(...stepsByBody),waits:[].concat(...parts.map(waitsOf)),laps,skipped};",
    "result.ageMs = Date.now() - openedAt;",
    "} finally {",
    "const endReset = await gm.browser_reset({});",
    "if (!endReset || endReset.ok !== true) throw new Error('browser close failed: ' + String(endReset && endReset.error));",
    "}",
    "return result;"
  ].join(nl);
}

async function drive(bodies, readOnly, answer, callMs) {
  const blocks = bodies.flatMap(function(body, index) { return browserBlocks(body).map(function(block) { return { owner: index, ...budgeted(block) }; }); });
  const warm = browserBlocks("url=https://app/\n" + until("app ready", "true", 9000, { guard: 200000 })).map(budgeted);
  const sent = [];
  let resets = 0;
  let clock = 0;
  const gm = {
    browser_reset: async function() { resets += 1; return { ok: true }; },
    browser: async function(request) { sent.push(request.raw_body); clock += callMs; return answer(request.raw_body); }
  };
  const run = new (Object.getPrototypeOf(async function() {}).constructor)("gm", "Date", browserCode(blocks, warm, blocks.map(function(item) { return item.owner; }), readOnly));
  try { return { result: await run(gm, { now: function() { return clock; } }), sent, resets: () => resets }; }
  catch (error) { return { error, sent, resets: () => resets }; }
}

async function selfTest() {
  const answered = function(met) { return function(raw) { const pages = []; for (const line of raw.split(nl)) { if (line.includes("zdbWaitId=")) pages.push({ op: "eval", value: JSON.stringify({ zdbWait: "w", ok: met }) }); else if (line.startsWith("eval=")) pages.push({ op: "eval", value: line.slice(5) }); } return { ok: true, exit_code: 0, pages, steps: [{ action: "eval" }] }; }; };
  const body = ["eval=one", until("row", "true", 9000, { guard: 200000, soft: true }), "eval=two"].join(nl);
  const quick = await drive([body, "eval=three"], true, answered(true), 1000);
  assert.equal(quick.sent.length, 4, "slices after a met wait are not sent: warm, first slice, two, three");
  assert.deepEqual(quick.result.evalValuesByBody, [["one", "two"], ["three"]]);
  assert.equal(quick.result.skipped, 4);
  assert.equal(quick.result.ageMs, 4000);
  const slow = await drive([body], true, answered(false), 1000);
  assert.equal(slow.sent.length, 7, "an unmet wait keeps every slice");
  const posting = await drive(["eval=a", "type=x", "eval=b"].map(function(line) { return [line, until(line, "true", 9000)].join(nl); }), false, answered(true), 100000);
  assert.match(String(posting.error?.message), /too old to post/);
  assert.ok(!posting.sent.some(function(raw) { return raw.includes("type=x"); }), "nothing is typed into an old browser");
  assert.equal(posting.resets(), 2, "the browser is closed after a refusal");
  const reading = await drive(["eval=a", "eval=b", "eval=c"], true, answered(true), 100000);
  assert.ok(reading.result && reading.result.ageMs > BROWSER_MAX_AGE_MS);
  const lookingAfter = await drive(["eval=a", "type=x", "eval=late"].map(function(line) { return [line, until(line, "true", 9000)].join(nl); }), false, answered(true), 70000);
  assert.ok(lookingAfter.result && lookingAfter.result.ageMs > BROWSER_POST_BY_MS, "reading after a post is not refused");
  assert.ok(writes("press=Enter") && writes("eval=/*zdbPost*/1") && !writes("eval=1"));
  console.log("BROWSER_SESSION_SELF_TEST_PASS cases=10");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await selfTest();
