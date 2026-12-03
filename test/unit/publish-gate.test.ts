import test from "node:test";
import assert from "node:assert/strict";
import type { Event } from "nostr-tools";
import { isEphemeral, PublishGate, replaceableKey } from "../../src/publish-gate.js";
import { loadConfig } from "../../src/config.js";

let clock = 1_000_000;
const sign = (kind: number, d?: string, content = "x"): Event => ({ id: "id" + String(Math.random()), pubkey: "ab".repeat(32), sig: "", kind, created_at: Math.floor(clock / 1000), tags: d === undefined ? [] : [["d", d]], content });

function gate(options: { burst?: number; perMinute?: number; maxQueue?: number } = {}): { gate: PublishGate; sent: Event[]; advance: (ms: number) => void } {
  clock = 1_000_000;
  const sent: Event[] = [];
  const instance = new PublishGate({ burst: 10, perMinute: 60, maxQueue: 1000, ...options, now: () => clock });
  return { gate: instance, sent, advance: (ms) => { for (let left = ms; left > 0; left -= 1000) { clock += Math.min(1000, left); instance.drain(); } } };
}

test("a burst above the bucket is queued, not sent, and drains at the refill rate", () => {
  const h = gate();
  for (let index = 0; index < 40; index += 1) h.gate.submit(sign(42, undefined, String(index)), (event) => h.sent.push(event));
  assert.equal(h.sent.length, 10);
  assert.equal(h.gate.stats().depth, 30);
  h.advance(10_000);
  assert.equal(h.sent.length, 20);
  h.advance(30_000);
  assert.equal(h.sent.length, 40);
  assert.equal(h.gate.stats().depth, 0);
  assert.equal(h.sent.map((event) => event.content).join(","), Array.from({ length: 40 }, (_, index) => String(index)).join(","));
});

test("in every sliding minute the gate sends at most burst plus the per-minute rate, whatever the arrival pattern", () => {
  const h = gate({ burst: 30, perMinute: 84 });
  const times: number[] = [];
  let seed = 7;
  for (let second = 0; second < 600; second += 1) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const arrivals = seed % 17 === 0 ? 120 : seed % 5;
    for (let index = 0; index < arrivals; index += 1) h.gate.submit(sign(42, undefined, String(second) + ":" + String(index)), () => { times.push(clock); });
    h.advance(1000);
  }
  let worst = 0;
  for (const at of times) worst = Math.max(worst, times.filter((time) => time > at - 60_000 && time <= at).length);
  assert.ok(worst <= 30 + 84, "worst minute sent " + String(worst));
  assert.ok(worst >= 84, "the gate should be using its budget, worst minute " + String(worst));
});

test("a replaceable event queued twice keeps only the newest and distinct keys, chat and ephemeral kinds are not merged", () => {
  const h = gate({ burst: 1 });
  h.gate.submit(sign(42), (event) => h.sent.push(event));
  for (let index = 0; index < 5; index += 1) h.gate.submit(sign(30078, "presence", String(index)), (event) => h.sent.push(event));
  h.gate.submit(sign(30078, "other"), (event) => h.sent.push(event));
  h.gate.submit(sign(42, undefined, "a"), (event) => h.sent.push(event));
  h.gate.submit(sign(42, undefined, "a"), (event) => h.sent.push(event));
  assert.equal(h.gate.stats().coalesced, 4);
  assert.equal(h.gate.stats().depth, 4);
  h.advance(60_000);
  assert.deepEqual(h.sent.filter((event) => event.kind === 30078 && event.tags[0][1] === "presence").map((event) => event.content), ["4"]);
  assert.equal(h.sent.filter((event) => event.kind === 42).length, 3);
});

test("ephemeral events wait at most the ephemeral ttl; regular events wait much longer", () => {
  const h = gate({ burst: 1, perMinute: 1 });
  h.gate.submit(sign(42, undefined, "first"), (event) => h.sent.push(event));
  h.gate.submit(sign(20042, undefined, "typing"), (event) => h.sent.push(event));
  h.gate.submit(sign(42, undefined, "later"), (event) => h.sent.push(event));
  h.advance(6000);
  assert.equal(h.gate.stats().droppedStale, 1);
  assert.equal(h.gate.stats().depth, 1);
  h.advance(60_000);
  assert.deepEqual(h.sent.map((event) => event.content), ["first", "later"]);
});

test("overflow drops ephemeral events first, then the oldest, and counts them", () => {
  const h = gate({ burst: 1, perMinute: 1, maxQueue: 3 });
  const dropped: string[] = [];
  h.gate.onDrop = (reason, event) => dropped.push(reason + ":" + event.content);
  h.gate.submit(sign(42, undefined, "sent"), () => undefined);
  h.gate.submit(sign(42, undefined, "r1"), () => undefined);
  h.gate.submit(sign(20042, undefined, "e1"), () => undefined);
  h.gate.submit(sign(42, undefined, "r2"), () => undefined);
  h.gate.submit(sign(42, undefined, "r3"), () => undefined);
  h.gate.submit(sign(42, undefined, "r4"), () => undefined);
  assert.deepEqual(dropped, ["overflow:e1", "overflow:r1"]);
  assert.equal(h.gate.stats().droppedOverflow, 2);
  assert.equal(h.gate.stats().depth, 3);
});

test("attach replaces a pool's publish and disables its own budget, and metrics expose queue and drops", () => {
  const h = gate({ burst: 1 });
  const seen: Event[] = [];
  const pool = { publish: (event: Event) => { seen.push(event); return true; }, budget: { tokens: 1 } as unknown };
  h.gate.attach(pool);
  assert.equal(pool.budget, null);
  assert.equal(pool.publish(sign(42, undefined, "a")), true);
  assert.equal(pool.publish(sign(42, undefined, "b")), true);
  assert.equal(seen.length, 1);
  const names = h.gate.samples().map((sample) => sample.name);
  for (const name of ["publish.queue_depth", "publish.queued", "publish.dropped", "publish.coalesced", "publish.sent"]) assert.ok(names.includes(name), name);
  assert.equal(h.gate.samples().find((sample) => sample.name === "publish.queue_depth")?.value, 1);
});

test("kind helpers and the config guard keep the bucket under the strictest relay limit", () => {
  assert.equal(isEphemeral(20042), true);
  assert.equal(isEphemeral(42), false);
  assert.equal(replaceableKey(sign(42)), null);
  assert.match(String(replaceableKey(sign(30078, "x"))), /^30078:[0-9a-f]{64}:x$/);
  const base = { DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "" };
  const config = loadConfig(base);
  assert.ok(config.relayPublishBurst + config.relayPublishPerMinute <= 120);
  assert.throws(() => loadConfig({ ...base, RELAY_PUBLISH_BURST: "60", RELAY_PUBLISH_PER_MINUTE: "100" }), /must not exceed 120/);
});

test("speaking edges leave a reserve and a chat message passes the edges already waiting", () => {
  const h = gate({ burst: 30, perMinute: 60 });
  for (let index = 0; index < 100; index += 1) h.gate.submit({ ...sign(20043, undefined, String(index)), tags: [["r", "room"], ["u", String(index)]] }, (event) => h.sent.push(event));
  assert.equal(h.sent.length, 20);
  h.gate.submit(sign(42, undefined, "chat"), (event) => h.sent.push(event));
  assert.equal(h.sent.at(-1)?.content, "chat");
  const before = h.sent.length;
  h.advance(4000);
  assert.ok(h.sent.length - before <= 4, "queued edges only use what refills above the reserve");
});
