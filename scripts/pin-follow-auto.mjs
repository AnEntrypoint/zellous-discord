import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { FOLLOW_INTERVAL_MS, LAG_ALERT_MS, followRefusal } from "./lib/follow-cadence.mjs";
import { extractPin, judgeMove, pinnedIn } from "./pin-drift.mjs";

const PAGE = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";
const GATE = process.env.ZDB_GATE_TICKET || "/config/workspace/hyperagent/scripts/gate-ticket.cjs";
const STATE = "data/auto-follow.json";
const RETRY_AFTER_FAILURE_MS = FOLLOW_INTERVAL_MS;
const NEAR_RED_MS = LAG_ALERT_MS - 3600000;

export function lagUrgent(verdict) {
  if (!verdict) return "";
  if (verdict.urgent || verdict.alert) return verdict.why ?? "the lag is red";
  return verdict.ageMs !== null && verdict.ageMs >= NEAR_RED_MS ? "the lag is within an hour of red" : "";
}

export function decideAuto(input) {
  if (!/^[0-9a-f]{40}$/.test(input.live ?? "")) return { action: "wait", reason: "the live Pages pin could not be read" };
  if (input.live === input.pinned) return { action: "wait", reason: "the bridge pins the live pin" };
  if (input.busy) return { action: "wait", reason: input.busy };
  if (!input.clean) return { action: "wait", reason: "the working tree has changes" };
  if (input.branch !== "main") return { action: "wait", reason: "the checkout is on " + input.branch };
  if (input.ahead !== 0 || input.behind !== 0) return { action: "wait", reason: "main differs from origin/main (ahead " + String(input.ahead) + ", behind " + String(input.behind) + ")" };
  const refusal = followRefusal({ target: input.live, live: input.live, lastFollowMs: input.lastFollowMs, now: input.now, urgent: input.urgent, anyway: false });
  if (refusal) return { action: "wait", reason: refusal };
  if (input.failed && input.failed.pin === input.live && input.now - input.failed.atMs < RETRY_AFTER_FAILURE_MS) return { action: "wait", reason: "the follow of " + input.live.slice(0, 7) + " failed at " + input.failed.step + " and is tried again after " + new Date(input.failed.atMs + RETRY_AFTER_FAILURE_MS).toISOString() };
  return { action: "follow", reason: "follow " + input.pinned.slice(0, 7) + " to " + input.live.slice(0, 7) };
}

function selfTest() {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const now = 1000 * 3600 * 100;
  const base = { live: b, pinned: a, busy: "", clean: true, branch: "main", ahead: 0, behind: 0, lastFollowMs: now - FOLLOW_INTERVAL_MS - 1, now, urgent: "", failed: null };
  assert.equal(decideAuto(base).action, "follow");
  for (const change of [{ live: null }, { live: a }, { busy: "a window is running" }, { clean: false }, { branch: "wip" }, { ahead: 1 }, { behind: 2 }, { lastFollowMs: now - 3600000 }, { failed: { pin: b, atMs: now - 60000, step: "window A" } }]) assert.equal(decideAuto({ ...base, ...change }).action, "wait", JSON.stringify(change));
  assert.equal(decideAuto({ ...base, lastFollowMs: now - 3600000, urgent: "a witness failed" }).action, "follow");
  assert.equal(decideAuto({ ...base, failed: { pin: a, atMs: now - 60000, step: "window A" } }).action, "follow");
  assert.equal(decideAuto({ ...base, failed: { pin: b, atMs: now - RETRY_AFTER_FAILURE_MS - 1, step: "window A" } }).action, "follow");
  assert.equal(lagUrgent(null), "");
  assert.equal(lagUrgent({ ageMs: 4 * 3600000, urgent: false, alert: false }), "");
  assert.notEqual(lagUrgent({ ageMs: 5 * 3600000, urgent: false, alert: false }), "");
  assert.notEqual(lagUrgent({ ageMs: null, urgent: true, alert: false, why: "x" }), "");
  console.log("PIN_FOLLOW_AUTO_SELF_TEST_PASS cases=17");
}

function sh(command, args, options = {}) {
  const gated = options.gate && existsSync(GATE);
  const result = spawnSync(gated ? process.execPath : command, gated ? [GATE, "run", options.gate, "--", command, ...args] : args, { encoding: "utf8", stdio: options.quiet ? ["ignore", "pipe", "pipe"] : "inherit", maxBuffer: 1 << 26, env: { ...process.env, ...(options.env ?? {}) } });
  return { status: result.status ?? 1, out: String(result.stdout ?? "").trim() };
}

function readState() {
  try { return JSON.parse(readFileSync(STATE, "utf8")); } catch { return {}; }
}

function writeState(state) {
  mkdirSync("data", { recursive: true });
  writeFileSync(STATE, JSON.stringify(state), { mode: 0o600 });
}

function say(line) {
  console.log(new Date().toISOString() + " " + line);
}

async function gather() {
  sh("git", ["fetch", "-q", "origin"], { quiet: true });
  const page = await fetch(PAGE, { signal: AbortSignal.timeout(30000), headers: { "cache-control": "no-cache" } }).catch(() => null);
  const live = page?.ok ? extractPin(await page.text()) : null;
  const counts = sh("git", ["rev-list", "--left-right", "--count", "origin/main...HEAD"], { quiet: true }).out.split(/\s+/).map(Number);
  const running = sh("pgrep", ["-f", "final-window.mjs|pin-follow.mjs|live-restart.mjs"], { quiet: true });
  const last = sh("git", ["log", "-1", "--format=%ct", "-G", "LIVE_WIREWEAVE_PIN = ", "--", "src/config.ts"], { quiet: true }).out;
  const pinned = pinnedIn(readFileSync("src/config.ts", "utf8"));
  const verdict = live && pinned && live !== pinned ? await judgeMove(live, pinned).catch(() => null) : null;
  const failure = existsSync("data/live-page-failure.json") ? "a witness failed against the live page" : lagUrgent(verdict);
  return {
    live,
    pinned,
    busy: running.status === 0 ? "a window, follow or restart is running" : "",
    clean: sh("git", ["status", "--porcelain"], { quiet: true }).out === "",
    branch: sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], { quiet: true }).out,
    behind: counts[0] ?? 0,
    ahead: counts[1] ?? 0,
    lastFollowMs: last ? Number(last) * 1000 : null,
    now: Date.now(),
    urgent: process.env.PIN_FOLLOW_URGENT || failure,
    failed: readState().failed ?? null
  };
}

function giveUp(live, step, undo) {
  writeState({ ...readState(), failed: { pin: live, step, atMs: Date.now() } });
  say("AUTO_FOLLOW_FAILED pin=" + live.slice(0, 7) + " step=" + step + (undo ? " reverted" : " left in place; fix forward"));
  process.exitCode = 1;
}

function revert(live, step) {
  sh("git", ["revert", "--no-edit", "HEAD"]);
  sh("npm", ["ci", "--ignore-scripts"], { quiet: true });
  sh("npm", ["run", "build"], { quiet: true });
  giveUp(live, step, true);
}

async function run() {
  const state = await gather();
  const decision = decideAuto(state);
  say("AUTO_FOLLOW_DECISION " + decision.action + ": " + decision.reason);
  if (decision.action !== "follow" || process.argv.includes("--dry-run")) return;
  const live = state.live;
  writeState({ ...readState(), running: { pin: live, at: new Date().toISOString() } });
  if (sh("npm", ["run", "pin:follow", "--", live]).status !== 0) return giveUp(live, "pin:follow", false);
  const move = () => sh("git", ["checkout", "--", "."]) && sh("git", ["clean", "-fdq", "--", "docs", "scripts", "src", "test"]);
  if (sh("npm", ["run", "build"]).status !== 0) { move(); sh("npm", ["ci", "--ignore-scripts"], { quiet: true }); return giveUp(live, "build", true); }
  sh("node", ["scripts/wireweave-graph-check.mjs", "--classify"]);
  if (sh("npm", ["run", "graph:check"]).status !== 0) { move(); sh("npm", ["ci", "--ignore-scripts"], { quiet: true }); return giveUp(live, "graph:check", true); }
  sh("git", ["add", "-A"]);
  if (sh("git", ["commit", "-qm", "Follow wireweave " + live.slice(0, 7) + " (automatic)"]).status !== 0) return giveUp(live, "commit", false);
  const head = sh("git", ["rev-parse", "HEAD"], { quiet: true }).out;
  say("AUTO_FOLLOW_COMMITTED " + head.slice(0, 7));
  if (sh("npm", ["run", "window:a"], { gate: "zellous-discord-scripts" }).status !== 0) return revert(live, "window A");
  if (sh("git", ["rev-parse", "HEAD"], { quiet: true }).out !== head || sh("git", ["status", "--porcelain", "--", "src", "test", "scripts", "package.json"], { quiet: true }).out !== "") return giveUp(live, "the tree changed during window A", false);
  if (sh("npm", ["run", "backup:run"]).status !== 0) return giveUp(live, "backup", false);
  if (sh("npm", ["run", "live:restart"]).status !== 0) return giveUp(live, "restart", false);
  say("AUTO_FOLLOW_RESTARTED " + head.slice(0, 7));
  if (sh("npm", ["run", "window:b"], { gate: "zellous-discord-ui" }).status !== 0) return giveUp(live, "window B", false);
  writeState({ followed: { pin: live, at: new Date().toISOString(), commit: head } });
  say("AUTO_FOLLOW_DONE pin=" + live.slice(0, 7));
}

if (process.argv.includes("--self-test")) selfTest();
else await run();
