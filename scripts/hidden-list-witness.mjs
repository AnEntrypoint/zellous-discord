import assert from "node:assert/strict";
import { listContext, listedHidden, hiddenSet } from "./lib/hidden-list.mjs";
import { queryEach } from "./lib/relay-each.mjs";

export function judge(label, served, hidden, quorum) {
  const failures = [];
  const warnings = [];
  const all = Object.values(served).flat();
  const newest = [...all].sort(function(a, b) { return b.created_at - a.created_at; })[0] ?? null;
  const bad = newest ? listedHidden(newest, hidden) : [];
  if (bad.length > 0) failures.push(label + ": the newest list names channels @everyone cannot view: " + bad.join(","));
  let clean = 0;
  for (const [relay, events] of Object.entries(served)) {
    const own = [...events].sort(function(a, b) { return b.created_at - a.created_at; });
    if (own.length === 0) { if (newest) warnings.push(label + ": " + relay + " serves no version"); continue; }
    const listed = listedHidden(own[0], hidden);
    if (listed.length === 0) clean += 1;
    else warnings.push(label + ": " + relay + " still serves a version naming " + listed.join(",") + " as its newest");
    const older = own.slice(1).filter(function(event) { return listedHidden(event, hidden).length > 0; });
    if (older.length > 0) warnings.push(label + ": " + relay + " also serves " + older.length + " older version(s) naming hidden channels");
  }
  if (quorum > 0 && clean < quorum) failures.push(label + ": only " + clean + " relays serve a clean list, quorum is " + quorum);
  return { failures, warnings, clean, newest };
}

function selfTest() {
  const open = "200000000000000001";
  const secret = "200000000000000002";
  const category = "200000000000000003";
  const hidden = hiddenSet(new Map([[open, true], [secret, false], [category, false]]), [{ id: open, name: "open" }, { id: secret, name: "secret" }, { id: category, name: "vault" }]);
  const list = function(at, channels, categories = []) { return { id: String(at), created_at: at, content: JSON.stringify({ channels, categories }) }; };
  const clean = list(2, [{ id: "room-" + open, name: "open" }]);
  assert.equal(judge("l", { a: [clean], b: [clean] }, hidden, 2).failures.length, 0);
  for (const dirty of [
    list(3, [{ id: "room-" + secret, name: "renamed", restricted: true }]),
    list(3, [{ id: "elsewhere", name: "Secret" }]),
    list(3, [{ id: "t1", name: "x", parentChannelId: "room-" + secret }]),
    list(3, [{ id: "room-" + open, name: "open" }], [{ id: category, name: "renamed" }])
  ]) assert.ok(judge("l", { a: [dirty], b: [clean] }, hidden, 1).failures.length > 0, "a hidden entry in the newest list did not fail");
  const stale = judge("l", { a: [clean], b: [clean], c: [list(1, [{ id: "room-" + secret }])] }, hidden, 2);
  assert.equal(stale.failures.length, 0);
  assert.equal(stale.warnings.length, 1);
  assert.ok(judge("l", { a: [clean], b: [], c: [] }, hidden, 2).failures.length > 0, "below quorum did not fail");
  console.log("HIDDEN_LIST_SELF_TEST_PASS cases=7");
}

async function main() {
  const context = await listContext();
  const failures = [];
  const counts = [];
  for (const entry of context.lists) {
    const served = await queryEach(context.config.nostrRelays, [{ kinds: [30078], authors: [entry.author], "#d": [entry.d], limit: 20 }]);
    const verdict = judge(entry.label, served, context.hidden, entry.quorum ? context.config.nostrQuorum ?? 3 : 0);
    failures.push(...verdict.failures);
    for (const warning of verdict.warnings) console.log("HIDDEN_LIST_WARNING " + warning);
    counts.push(entry.label + "=" + (verdict.newest ? JSON.parse(verdict.newest.content).channels.length + " channels, clean on " + verdict.clean + "/" + context.config.nostrRelays.length : "absent"));
  }
  if (failures.length > 0) { for (const failure of failures) console.log("HIDDEN_LIST_FAIL " + failure); process.exitCode = 1; return; }
  console.log("HIDDEN_LIST_PASS hidden=" + context.hidden.ids.size + " " + counts.join("; "));
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
