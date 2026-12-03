import { acquireRelayBudget } from "../dist/relay-budget.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, requireOwnerKey, resolveServerId } from "../dist/identity.js";
import { buildOwnerBundle } from "../dist/live/discover.js";
import { liveGuildIconUrl, liveGuildName } from "../dist/live/source.js";

const baseBackoffMs = 10 * 60 * 1000;
const maxBackoffMs = 2 * 60 * 60 * 1000;
const retryWaitMs = 45 * 1000;

export function classify(outcome) {
  const text = String(outcome ?? "").toLowerCase();
  if (text === "accepted" || text === "current") return text;
  if (text === "timeout") return "timeout";
  if (text.includes("rate-limit") || text.includes("rate limit") || text.includes("slow down") || text.includes("too many")) return "rate-limited";
  if (text.includes("connection") || text.includes("503") || text.includes("refused")) return "unreachable";
  return "rejected";
}

export function backoffFor(strikes) {
  return Math.min(baseBackoffMs * 2 ** Math.max(strikes - 1, 0), maxBackoffMs);
}

export function relayAllowed(relayState, nowMs) {
  if (relayState && Number(relayState.retryAfter ?? 0) > nowMs) return { ok: false, reason: "backoff until " + new Date(relayState.retryAfter).toISOString() };
  return { ok: true, reason: null };
}

export function nextRelayState(previous, outcome, nowMs, tree) {
  const kind = classify(outcome);
  const failed = kind === "rate-limited" || kind === "unreachable" || kind === "timeout";
  const strikes = failed ? Number(previous?.strikes ?? 0) + 1 : 0;
  return { status: kind, at: nowMs, tree, strikes, retryAfter: failed ? nowMs + backoffFor(strikes) : 0 };
}

function selfTest() {
  const now = Date.parse("2026-11-28T19:00:00Z");
  assert.equal(classify("rejected: rate-limited: slow down matey"), "rate-limited");
  assert.equal(classify("rejected: connection failure: connection failed"), "unreachable");
  assert.equal(classify("timeout"), "timeout");
  assert.equal(classify("accepted"), "accepted");
  assert.equal(classify("rejected: blocked: not on whitelist"), "rejected");
  assert.equal(backoffFor(1), 10 * 60 * 1000);
  assert.equal(backoffFor(2), 20 * 60 * 1000);
  assert.equal(backoffFor(20), 2 * 60 * 60 * 1000);
  const limited = nextRelayState(null, "rejected: rate-limited: slow down matey", now, "abc");
  assert.equal(relayAllowed(limited, now + 5 * 60 * 1000).ok, false, "a rate-limited relay was written to inside its backoff");
  assert.equal(relayAllowed(limited, now + 11 * 60 * 1000).ok, true, "a rate-limited relay stayed blocked after its backoff");
  const twice = nextRelayState(limited, "rejected: rate-limited: slow down matey", now + 11 * 60 * 1000, "abc");
  assert.equal(twice.strikes, 2);
  assert.ok(twice.retryAfter - (now + 11 * 60 * 1000) === 20 * 60 * 1000, "backoff did not double");
  const recovered = nextRelayState(twice, "accepted", now + 40 * 60 * 1000, "abc");
  assert.equal(recovered.strikes, 0);
  assert.equal(relayAllowed(recovered, now + 41 * 60 * 1000).ok, true);
  assert.equal(nextRelayState(null, "rejected: blocked: not on whitelist", now, "abc").retryAfter, 0);
  console.log("RELAY_HEAL_SELF_TEST_PASS cases=12");
}

async function attempt(pool, relay, event) {
  await acquireRelayBudget(loadConfigFromEnvFile(), 1);
  const timeout = new Promise(function(resolve) { setTimeout(function() { resolve("timeout"); }, 15000); });
  return await Promise.race([Promise.allSettled(pool.publish([relay], event)).then(function(settled) { return settled[0].status === "fulfilled" ? "accepted" : "rejected: " + String(settled[0].reason?.message ?? settled[0].reason); }), timeout]);
}

async function newest(pool, relay, owner, dTag) {
  const timeout = new Promise(function(resolve) { setTimeout(function() { resolve([]); }, 8000); });
  const events = await Promise.race([pool.querySync([relay], { kinds: [34550], authors: [owner], "#d": [dTag], limit: 5 }, { maxWait: 6000 }).catch(function() { return []; }), timeout]);
  return events.sort(function(a, b) { return b.created_at - a.created_at; })[0] ?? null;
}

async function main() {
  const config = loadConfigFromEnvFile();
  const owner = ownerHex(config);
  const serverId = resolveServerId(config, owner);
  const tree = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  const statePath = join(config.bridgeStateDir, "relay-heal.json");
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
  const relayStates = { ...(state.relays ?? {}) };
  const name = await liveGuildName(config);
  const icon = await liveGuildIconUrl(config);
  const event = buildOwnerBundle(config, serverId, [], requireOwnerKey(config), Math.floor(Date.now() / 1000), name, icon, function(list) { return list; })[0];
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: false });
  const results = {};
  try {
    for (const relay of config.nostrRelays) {
      const current = await newest(pool, relay, owner, config.zellousServerDTag);
      const currentName = String((current?.tags.find(function(tag) { return tag[0] === "name"; }) || [])[1] ?? "");
      const currentIcon = String((current?.tags.find(function(tag) { return tag[0] === "icon"; }) || [])[1] ?? "");
      if (current && currentName === name && currentIcon === icon) { results[relay] = "current"; continue; }
      const allowed = relayAllowed(relayStates[relay], Date.now());
      if (!allowed.ok) { results[relay] = "skipped: " + allowed.reason; continue; }
      let outcome = await attempt(pool, relay, event);
      if (classify(outcome) === "rate-limited") {
        await new Promise(function(resolve) { setTimeout(resolve, retryWaitMs); });
        outcome = await attempt(pool, relay, event);
      }
      relayStates[relay] = nextRelayState(relayStates[relay], outcome, Date.now(), tree);
      results[relay] = outcome + " (" + classify(outcome) + (relayStates[relay].retryAfter ? ", next attempt after " + new Date(relayStates[relay].retryAfter).toISOString() : "") + ")";
    }
  } finally { pool.destroy(); }
  writeFileSync(statePath, JSON.stringify({ at: Date.now(), atIso: new Date().toISOString(), tree, results, relays: relayStates }), { mode: 0o600 });
  console.log("RELAY_HEAL_DONE tree=" + tree + " " + JSON.stringify(results));
}

if (process.argv.includes("--self-test")) selfTest();
else if (process.argv[1] && process.argv[1].endsWith("relay-heal.mjs")) await main();
