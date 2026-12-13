import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";

const PREFIX = "zellous-rtc";
const TYPES = ["offer", "answer", "ice", "relay", "bye"];
export const KEEP_SECONDS = 86400;
export const BATCH = 100;
const EXTRA_RELAYS = ["wss://relay.damus.io", "wss://nos.lol"];
const PAGE = 500;
const MOST_PAGES = 100;

export function addressOf(event) {
  const found = event.tags.filter(function(tag) { return tag[0] === "d"; });
  return found.length === 1 ? String(found[0][1]) : "";
}

export function oldSignal(event, authors, cutoff) {
  if (event.kind !== 30078 || !authors.has(event.pubkey) || !(event.created_at < cutoff)) return false;
  if (event.tags.some(function(tag) { return tag[0] === "s" || tag[0] === "t"; })) return false;
  const parts = addressOf(event).split(":");
  if (parts.length !== 6 || parts[0] !== PREFIX || parts[2] !== event.pubkey || !TYPES.includes(parts[4]) || !parts[1] || !parts[3] || !parts[5]) return false;
  return verifyEvent(JSON.parse(JSON.stringify(event)));
}

export function removals(events, secrets, now) {
  const out = [];
  for (const [pubkey, secret] of secrets) {
    const own = events.filter(function(event) { return event.pubkey === pubkey; });
    for (let at = 0; at < own.length; at += BATCH) {
      const ids = own.slice(at, at + BATCH).map(function(event) { return event.id; });
      out.push({ pubkey, ids, event: finalizeEvent({ kind: 5, created_at: now, tags: [["k", "30078"]].concat(ids.map(function(id) { return ["e", id]; })), content: "old voice connection signals removed" }, secret) });
    }
  }
  return out;
}

export const RETRY_ROUNDS = 4;
export const RETRY_WAIT_MS = 30000;

export function stuck(state, asked, relays) {
  return Object.fromEntries(relays.map(function(relay) { return [relay, state[relay].events.filter(function(event) { return asked.has(event.id); })]; }).filter(function(row) { return row[1].length > 0; }));
}

export function counts(events) {
  const types = {};
  const rooms = new Set();
  for (const event of events) {
    const parts = addressOf(event).split(":");
    types[parts[4]] = (types[parts[4]] ?? 0) + 1;
    rooms.add(parts[1]);
  }
  const times = events.map(function(event) { return event.created_at; });
  const day = function(value) { return new Date(value * 1000).toISOString().slice(0, 10); };
  return { records: events.length, types, rooms: rooms.size, from: times.length ? day(Math.min(...times)) : null, to: times.length ? day(Math.max(...times)) : null };
}

export async function readPaged(ask, authors, cutoff) {
  const found = new Map();
  let until = cutoff;
  for (let page = 0; page < MOST_PAGES; page += 1) {
    const answer = await ask({ kinds: [30078], authors, until, limit: PAGE });
    const before = found.size;
    for (const event of answer.events) found.set(event.id, event);
    if (!answer.answered) return { events: [...found.values()], complete: false, cut: answer.cut };
    if (found.size === before) return { events: [...found.values()], complete: true };
    until = Math.min(...answer.events.map(function(event) { return event.created_at; }));
  }
  return { events: [...found.values()], complete: false };
}

function selfTest() {
  const key = generateSecretKey();
  const other = generateSecretKey();
  const mine = getPublicKey(key);
  const authors = new Set([mine]);
  const cutoff = 1000000;
  const make = function(secret, d, at, extra, kind) { return finalizeEvent({ kind: kind ?? 30078, created_at: at, tags: [["d", d]].concat(extra ?? []), content: "{}" }, secret); };
  const d = function(type, from) { return "zellous-rtc:room:" + (from ?? mine) + ":peer:" + type + ":1"; };
  const good = make(key, d("ice"), cutoff - 1, [["p", "peer"], ["r", "room"]]);
  assert.ok(oldSignal(good, authors, cutoff));
  assert.equal(KEEP_SECONDS, 86400);
  assert.equal(unreachable({ complete: false, events: [], cut: "connection failed" }), true);
  assert.equal(unreachable({ complete: false, events: [good], cut: "connection failed" }), false);
  assert.equal(unreachable({ complete: false, events: [], cut: "rate-limited" }), false);
  for (const refused of [make(key, d("ice"), cutoff), make(other, d("ice", getPublicKey(other)), 1), make(key, d("ice", getPublicKey(other)), 1), make(key, "zellous-ban:server:target", 1), make(key, "zellous-voice:room", 1), make(key, "zellous-rtcx:room:" + mine + ":peer:ice:1", 1), make(key, d("roles"), 1), make(key, d("ice") + ":more", 1), make(key, d("ice"), 1, [["s", "server"]]), make(key, d("ice"), 1, [["t", "x"]]), make(key, d("ice"), 1, [["d", "zellous-ban:x"]]), make(key, d("ice"), 1, [], 5), { ...good, content: "changed" }]) assert.equal(oldSignal(refused, authors, cutoff), false);
  const many = Array.from({ length: 230 }, function(_, index) { return { id: String(index).padStart(64, "0"), pubkey: mine }; });
  const made = removals(many, new Map([[mine, key]]), cutoff);
  assert.deepEqual(made.map(function(item) { return item.ids.length; }), [100, 100, 30]);
  assert.ok(made.every(function(item) { return item.event.kind === 5 && verifyEvent(JSON.parse(JSON.stringify(item.event))) && item.event.tags.filter(function(tag) { return tag[0] === "e"; }).length === item.ids.length && item.event.tags[0].join() === "k,30078"; }));
  assert.equal(removals(many, new Map([[getPublicKey(other), other]]), cutoff).length, 0);
  assert.deepEqual(counts([good]), { records: 1, types: { ice: 1 }, rooms: 1, from: "1970-01-12", to: "1970-01-12" });
  const state = { a: { events: [{ id: "1" }, { id: "2" }] }, b: { events: [{ id: "9" }] }, c: { events: [] } };
  assert.deepEqual(Object.keys(stuck(state, new Set(["1", "2"]), ["a", "b", "c"])), ["a"]);
  assert.deepEqual(stuck(state, new Set(["1"]), ["a"]).a.map(function(event) { return event.id; }), ["1"]);
  assert.deepEqual(stuck(state, new Set(["5"]), ["a", "b", "c"]), {});
  console.log("RTC_SIGNAL_DELETE_SELF_TEST_PASS cases=28");
}

async function pagingSelfTest() {
  const rows = Array.from({ length: 250 }, function(_, index) { return { id: String(index), created_at: index }; });
  const ask = async function(filter) { return { answered: true, events: rows.filter(function(row) { return row.created_at <= filter.until; }).reverse().slice(0, 100) }; };
  const all = await readPaged(ask, ["a"], 1000);
  assert.ok(all.complete && all.events.length === 250);
  const cut = await readPaged(async function() { return { answered: false, events: rows.slice(0, 3) }; }, ["a"], 1000);
  assert.ok(!cut.complete && cut.events.length === 3);
  assert.equal(reachedEnd([{ url: "wss://a", reason: "closed automatically on eose" }]), true);
  assert.equal(reachedEnd([{ url: "wss://a", reason: "rate-limited" }]), false);
  assert.equal(reachedEnd([]), false);
}

export function unreachable(row) {
  return !row.complete && row.events.length === 0 && /connection (failed|failure|timed out|refused)/.test(row.cut ?? "");
}

export function reachedEnd(reasons) {
  return reasons.length > 0 && reasons.every(function(item) { return String(item?.reason ?? item).includes("closed automatically on eose"); });
}

function asker(relay, SimplePool) {
  return function(filter) {
    const pool = new SimplePool({ enableReconnect: false });
    return new Promise(function(done) {
      const events = [];
      let finished = false;
      const end = function(answered, cut) { if (finished) return; finished = true; clearTimeout(timer); pool.destroy(); done({ answered, events, cut }); };
      const timer = setTimeout(function() { end(false, "no end in 20 s"); }, 20000);
      pool.subscribeManyEose([relay], filter, { maxWait: 15000, onevent: function(event) { events.push(event); }, onclose: function(reasons) { const cut = reachedEnd(reasons) ? "" : reasons.map(function(item) { return String(item?.reason ?? item); }).join(" ").slice(0, 160); if (cut) console.log("RTC_SIGNAL_READ_CUT " + relay + " " + cut); end(!cut, cut); } });
    });
  };
}

async function live(act) {
  const { loadConfigFromEnvFile } = await import("../dist/config.js");
  const identity = await import("../dist/identity.js");
  const { voiceBridgeKey } = await import("../dist/voice/zellous.js");
  const { publishAll } = await import("./lib/relay-each.mjs");
  const { SimplePool } = await import("nostr-tools");
  const { useWebSocketImplementation } = await import("nostr-tools/pool");
  useWebSocketImplementation(globalThis.WebSocket);
  const config = loadConfigFromEnvFile();
  const seed = identity.loadOrCreateSeed(config.bridgeStateDir);
  const keys = [["owner", identity.requireOwnerKey(config)], ["voice-bridge", voiceBridgeKey(config)], ["voice-bridge-plain", identity.deriveSecretKey(seed, "zellous-voice-bridge")], ["bridge-state", identity.bridgeStateKey(config)], ["bridge-derived", identity.deriveSecretKey(seed, "bridge")]];
  const secrets = new Map(keys.map(function(item) { return [getPublicKey(item[1]), item[1]]; }));
  const labels = new Map(keys.map(function(item) { return [getPublicKey(item[1]), item[0]]; }));
  const authors = new Set(secrets.keys());
  let relays = [...new Set(config.nostrRelays.concat(EXTRA_RELAYS))];
  const now = Math.floor(Date.now() / 1000);
  const cutoff = now - KEEP_SECONDS;
  const read = async function(until) {
    return Object.fromEntries(await Promise.all(relays.map(async function(relay) {
      const answer = await readPaged(asker(relay, SimplePool), [...authors], until);
      return [relay, { complete: answer.complete, cut: answer.cut, events: answer.events.filter(function(event) { return oldSignal(event, authors, until); }) }];
    })));
  };
  const before = await read(cutoff);
  const union = [...new Map(Object.values(before).flatMap(function(row) { return row.events; }).map(function(event) { return [event.id, event]; })).values()];
  console.log("RTC_SIGNAL_CUTOFF older than " + new Date(cutoff * 1000).toISOString());
  for (const relay of relays) console.log("RTC_SIGNAL_RELAY " + relay + " readComplete=" + String(before[relay].complete) + " " + JSON.stringify(counts(before[relay].events)));
  console.log("RTC_SIGNAL_TOTAL " + JSON.stringify(counts(union)));
  const gone = relays.filter(function(relay) { return unreachable(before[relay]); });
  if (gone.length) console.log("RTC_SIGNAL_UNREACHABLE " + gone.join(" ") + " not read again and sent nothing");
  relays = relays.filter(function(relay) { return !gone.includes(relay); });
  for (const pubkey of authors) console.log("RTC_SIGNAL_KEY " + labels.get(pubkey) + " " + pubkey.slice(0, 8) + " records=" + String(union.filter(function(event) { return event.pubkey === pubkey; }).length));
  const younger = await read(now + 60);
  const chosen = new Set(union.map(function(event) { return event.id; }));
  const kept = [...new Map(Object.values(younger).flatMap(function(row) { return row.events; }).filter(function(event) { return !chosen.has(event.id); }).map(function(event) { return [event.id, event]; })).values()];
  console.log("RTC_SIGNAL_KEPT_YOUNGER " + String(kept.length));
  const days = {};
  for (const event of kept) { const key = labels.get(event.pubkey) + " " + new Date(event.created_at * 1000).toISOString().slice(0, 10); days[key] = (days[key] ?? 0) + 1; }
  for (const key of Object.keys(days).sort()) console.log("RTC_SIGNAL_KEPT_DAY " + key + " " + String(days[key]));
  if (!act) { console.log("RTC_SIGNAL_DRY_RUN batches=" + String(removals(union, secrets, now).length) + " nothing published"); return; }
  const record = join(config.bridgeStateDir, "rtc-signal-delete-" + String(now) + ".json");
  writeFileSync(record, JSON.stringify({ at: now, cutoff, ids: union.map(function(event) { return event.id; }) }), { mode: 0o600 });
  chmodSync(record, 0o600);
  const batches = removals(union, secrets, now);
  const answered = Object.fromEntries(relays.map(function(relay) { return [relay, { accepted: 0, refused: 0, last: "" }]; }));
  for (const [index, batch] of batches.entries()) {
    const answers = await publishAll(config, relays, batch.event);
    for (const relay of relays) {
      const ok = String(answers[relay]).startsWith("accepted");
      answered[relay][ok ? "accepted" : "refused"] += 1;
      if (!ok) answered[relay].last = String(answers[relay]).slice(0, 140);
    }
    console.log("RTC_SIGNAL_BATCH " + String(index + 1) + "/" + String(batches.length) + " records=" + String(batch.ids.length) + " accepted=" + String(relays.filter(function(relay) { return String(answers[relay]).startsWith("accepted"); }).length) + "/" + String(relays.length));
    await new Promise(function(done) { setTimeout(done, 3000); });
  }
  await new Promise(function(done) { setTimeout(done, 30000); });
  let after = await read(cutoff);
  const asked = new Set(union.map(function(event) { return event.id; }));
  for (let round = 1; round <= RETRY_ROUNDS; round += 1) {
    const left = stuck(after, asked, relays);
    const names = Object.keys(left);
    if (names.length === 0) break;
    const again = [...new Map(Object.values(left).flat().map(function(event) { return [event.id, event]; })).values()];
    const retries = removals(again, secrets, Math.floor(Date.now() / 1000));
    for (const batch of retries) {
      await publishAll(config, names, batch.event);
      await new Promise(function(done) { setTimeout(done, 3000); });
    }
    console.log("RTC_SIGNAL_RETRY round=" + String(round) + "/" + String(RETRY_ROUNDS) + " relays=" + names.join(",") + " records=" + String(again.length) + " batches=" + String(retries.length));
    await new Promise(function(done) { setTimeout(done, RETRY_WAIT_MS * round); });
    after = await read(cutoff);
  }
  console.log("RTC_SIGNAL_REMAINING " + String(Object.values(stuck(after, asked, relays)).flat().length));
  for (const relay of relays) {
    const still = after[relay].events.filter(function(event) { return asked.has(event.id); }).length;
    console.log("RTC_SIGNAL_AFTER " + relay + " held=" + String(before[relay].events.length) + " stillServed=" + String(still) + " otherOldSignals=" + String(after[relay].events.length - still) + " readComplete=" + String(after[relay].complete) + " batchesAccepted=" + String(answered[relay].accepted) + " refused=" + String(answered[relay].refused) + (answered[relay].last ? " last: " + answered[relay].last : ""));
  }
}

if (process.argv.includes("--self-test")) {
  await pagingSelfTest();
  selfTest();
} else {
  await live(process.argv.includes("--delete"));
  process.exit(0);
}
