import assert from "node:assert/strict";
import WebSocket from "ws";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

const NAMELESS_P95_MS = 2500;
const NAMED_P95_MS = 2500;
const CACHED_P95_MS = 400;
const SOCKETS_PER_RELAY = 4;

function summary(rows) {
  const times = rows.map((row) => row.ms).sort((a, b) => a - b);
  const at = (share) => times.length === 0 ? 0 : times[Math.min(times.length - 1, Math.ceil(times.length * share) - 1)];
  return { senders: times.length, p50: at(0.5), p95: at(0.95), max: at(1) };
}

function judge(report) {
  assert.ok(report.nameless.senders >= 40 && report.named.senders >= 20, "too few senders were measured");
  assert.ok(report.nameless.p95 <= NAMELESS_P95_MS, "nameless p95 " + report.nameless.p95 + " ms");
  assert.ok(report.named.p95 <= NAMED_P95_MS, "named p95 " + report.named.p95 + " ms");
  assert.ok(report.namelessAgain.p95 <= CACHED_P95_MS && report.namedAgain.p95 <= CACHED_P95_MS, "a sender seen before p95 " + report.namelessAgain.p95 + " and " + report.namedAgain.p95 + " ms");
  assert.ok(report.socketsOpened <= report.relays * SOCKETS_PER_RELAY, "the lookups opened " + report.socketsOpened + " connections");
  assert.ok(report.namedMissed <= Math.floor(report.named.senders * 0.05), report.namedMissed + " named senders posted under the fallback");
}

if (process.argv.includes("--self-test")) {
  const fine = { senders: 50, p50: 100, p95: 200, max: 300 };
  const good = { nameless: fine, named: fine, namelessAgain: fine, namedAgain: fine, namedMissed: 0, relays: 4, socketsOpened: 8 };
  judge(good);
  for (const bad of [{ nameless: { ...fine, p95: 3800 } }, { named: { ...fine, p95: 9000 } }, { namelessAgain: { ...fine, p95: 700 } }, { namedMissed: 9 }, { socketsOpened: 640 }, { named: { ...fine, senders: 3 } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("NAME_SPEED_SELF_TEST_PASS");
  process.exit(0);
}

let socketsOpened = 0;
class CountedSocket extends WebSocket {
  constructor(...args) { super(...args); socketsOpened += 1; }
}
globalThis.WebSocket = CountedSocket;
const { SimplePool } = await import("nostr-tools");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { ZellousNames, friendlyGuestName, cleanName } = await import("../dist/live/names.js");
const { createNameRelays, createSecondLookup } = await import("../dist/live/name-sources.js");
const config = loadConfigFromEnvFile();
const serverId = resolveServerId(config, ownerHex(config));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const finder = new SimplePool();
const recent = await finder.querySync(config.nostrRelays, { kinds: [0], limit: 200 }, { maxWait: 8000 });
finder.close(config.nostrRelays);
const named = [...new Map(recent.filter((event) => { try { return cleanName(JSON.parse(event.content).name).length > 0; } catch { return false; } }).map((event) => [event.pubkey, event])).keys()].slice(0, Number(process.env.NAME_SPEED_NAMED ?? 60));
const nameless = Array.from({ length: Number(process.env.NAME_SPEED_NAMELESS ?? 100) }, () => getPublicKey(generateSecretKey()));

const relays = createNameRelays(config.nostrRelays);
await sleep(3000);
const before = socketsOpened;
const lookup = createSecondLookup(config.nostrRelays);
const names = new ZellousNames(relays, serverId, { direct: (filters, onEvent) => lookup.query(filters, onEvent) });

async function measure(keys) {
  const rows = [];
  const queue = [...keys];
  const worker = async () => {
    for (let key = queue.shift(); key; key = queue.shift()) {
      const started = performance.now();
      const name = await names.resolve(key);
      rows.push({ key, ms: Math.round(performance.now() - started), fallback: name === friendlyGuestName(key) });
      await sleep(150);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return rows;
}

const first = { nameless: await measure(nameless), named: await measure(named) };
await sleep(11000);
const again = { nameless: await measure(nameless.slice(0, 40)), named: await measure(named.slice(0, 40)) };
const report = { nameless: summary(first.nameless), named: summary(first.named), namelessAgain: summary(again.nameless), namedAgain: summary(again.named), namedMissed: first.named.filter((row) => row.fallback).length, relays: config.nostrRelays.length, socketsOpened: socketsOpened - before };
console.log("NAME_SPEED " + JSON.stringify(report));
await sleep(8000);
names.close();
lookup.close();
relays.disconnect();
try { judge(report); console.log("NAME_SPEED_PASS live relays, read only"); process.exit(0); } catch (error) { console.log("NAME_SPEED_FAIL " + error.message); process.exit(1); }
