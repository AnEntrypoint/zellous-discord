import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describeMove, extractPin, judgeMove, pinnedIn } from "./pin-drift.mjs";
import { followRefusal } from "./lib/follow-cadence.mjs";
import { FOLLOW_RECORD, packageDigest } from "./lib/follow-record.mjs";
import { chooseFollow, snapshot } from "./lib/wireweave-graph.mjs";

const anyway = process.env.PIN_FOLLOW_ANY === "1";
const page = anyway ? null : await fetch("https://anentrypoint.github.io/zellous/nostr-chat/index.html", { signal: AbortSignal.timeout(30000), headers: { "cache-control": "no-cache" } });
const LIVE = page?.ok ? extractPin(await page.text()) : null;
if (!anyway && !LIVE) throw new Error("the live Pages pin could not be read");
const NEW = process.argv[2] ?? LIVE;
if (!/^[0-9a-f]{40}$/.test(NEW ?? "")) throw new Error("usage: npm run pin:follow [-- <40 hex wireweave commit that live Pages serves>]");
const OLD = pinnedIn(readFileSync("src/config.ts", "utf8"));
if (!OLD) throw new Error("src/config.ts names no LIVE_WIREWEAVE_PIN");
if (OLD === NEW) throw new Error("the bridge already pins " + NEW);
const PREV = /const previousLivePin = "([0-9a-f]{40})"/.exec(readFileSync("scripts/live-alignment.mjs", "utf8"))?.[1];
if (!PREV) throw new Error("scripts/live-alignment.mjs names no previousLivePin");

const lastFollow = execFileSync("git", ["log", "-1", "--format=%ct", "-G", "LIVE_WIREWEAVE_PIN = ", "--", "src/config.ts"], { encoding: "utf8" }).trim();
const move = anyway ? null : await judgeMove(NEW, OLD);
const refusal = followRefusal({ target: NEW, live: LIVE, lastFollowMs: lastFollow ? Number(lastFollow) * 1000 : null, now: Date.now(), moveClass: move?.class, anyway });
if (refusal) throw new Error("PIN_FOLLOW_REFUSED " + refusal);
if (move) console.log("PIN_FOLLOW_MOVE " + describeMove(move));

if (!readFileSync("package-lock.json", "utf8").includes(OLD)) throw new Error("the installed wireweave is not the old pin; run npm ci --ignore-scripts first");
const before = snapshot(".");

function edit(file, change) {
  const before = readFileSync(file, "utf8");
  const after = change(before);
  if (after === before) throw new Error("no change made in " + file);
  writeFileSync(file, after);
}

const compare = await fetch("https://api.github.com/repos/AnEntrypoint/wireweave/compare/" + OLD + "..." + NEW, { signal: AbortSignal.timeout(30000), headers: { accept: "application/vnd.github+json" } }).then(function(response) { return response.ok ? response.json() : null; });
const files = compare ? compare.files.map(function(file) { return file.filename; }) : [];
const subjects = compare ? compare.commits.map(function(commit) { return commit.commit.message.split(String.fromCharCode(10))[0]; }) : [];
const date = new Date().toISOString().slice(0, 10);
const paragraph = String.fromCharCode(10) + "A live Pages read on " + date + " resolved wireweave pin " + NEW + "; the " + OLD + " to " + NEW + " drift changes " + (files.length ? "only " + files.join(" and ") : "files not listed (compare API unavailable)") + (subjects.length ? " (" + subjects.join("; ") + ")" : "") + ", reconciled by npm run live:alignment with every kind, room hash and relay default as recorded in docs/PROTOCOL.md. " + OLD + " is historical." + String.fromCharCode(10);

edit("src/config.ts", function(text) { return text.split(OLD).join(NEW); });
edit("scripts/config-check.mjs", function(text) { return text.split(OLD).join(NEW); });
edit("test/unit/live-alignment.test.ts", function(text) { return text.split(OLD).join(NEW); });
edit("scripts/live-alignment.mjs", function(text) { return text.replace('const livePin = "' + OLD + '"', 'const livePin = "' + NEW + '"').replace('const previousLivePin = "' + PREV + '"', 'const previousLivePin = "' + OLD + '"'); });
edit("scripts/spec-alignment.mjs", function(text) { return text.replace('  "' + OLD + '",' + String.fromCharCode(10), '  "' + NEW + '",' + String.fromCharCode(10) + '  "' + OLD + '",' + String.fromCharCode(10)).split("currentPin=" + OLD).join("currentPin=" + NEW); });
for (const doc of ["docs/LIVE_PIN_DIFF.md", "docs/PROTOCOL.md", "docs/RESEARCH.md", "docs/SPEC_ALIGNMENT.md"]) edit(doc, function(text) { return text.trimEnd() + String.fromCharCode(10) + paragraph; });
execFileSync("npm", ["install", "--ignore-scripts", "--save-exact", "github:AnEntrypoint/wireweave#" + NEW], { stdio: "inherit" });
const after = snapshot(".");
const decision = chooseFollow(before, after);
mkdirSync("data", { recursive: true, mode: 0o700 });
writeFileSync(FOLLOW_RECORD, JSON.stringify({ from: OLD, to: NEW, ...decision, digest: packageDigest(after.files) }), { mode: 0o600 });
console.log("PIN_FOLLOW_EDITED old=" + OLD + " new=" + NEW + " files=" + files.join(","));
console.log("PIN_FOLLOW_CHOICE " + decision.choice + (decision.reasons.length ? " because " + decision.reasons.join("; ") : " changed=" + decision.changed.join(",")) + " next=" + (decision.choice === "cheap" ? "move outside the wire: commit, npm run window:pin through the gate, push, no restart" : "wire files changed: commit, window A, push, restart, window B"));
