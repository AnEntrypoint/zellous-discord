import test from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey, finalizeEvent } from "nostr-tools/pure";
import type { Event } from "nostr-tools/pure";
import { GuestPresence } from "../../src/guests/engine.js";
import { RelayGuestPublisher } from "../../src/guests/publisher.js";
import { PublishGate, replaceableKey } from "../../src/publish-gate.js";

function worstPerSecond(events: Event[], userId: string): number {
  const times = events.filter((event) => event.tags.some((tag) => tag[0] === "u" && tag[1] === userId)).map((event) => Number(event.tags.find((tag) => tag[0] === "ms")?.[1])).sort((a, b) => a - b);
  let worst = 0;
  for (let i = 0; i < times.length; i += 1) { let n = 0; for (let j = i; j < times.length && times[j] - times[i] < 1000; j += 1) n += 1; worst = Math.max(worst, n); }
  return worst;
}

test("the publisher never publishes more than 5 edges per user per second even when called in a burst", () => {
  const published: Event[] = [];
  let clock = 1800000000000;
  const publisher = new RelayGuestPublisher({ publish: (event: Event) => { published.push(event); } }, generateSecretKey(), "owner:server", { warn() {} }, () => clock);
  for (let i = 0; i < 200; i += 1) { publisher.edge("room", "42", i % 2 === 0); clock += 1; }
  for (let i = 0; i < 40; i += 1) { publisher.edge("room", "42", i % 2 === 0); clock += 50; }
  assert.ok(worstPerSecond(published, "42") <= 5, "worst " + String(worstPerSecond(published, "42")));
  assert.ok(publisher.edgesDropped > 0);
  publisher.edge("room", "43", true);
  assert.equal(published.filter((event) => event.tags.some((tag) => tag[0] === "u" && tag[1] === "43")).length, 1);
  publisher.stop();
});

test("the engine plus publisher stay at or under 5 edges per second per user through flapping and a reconnect style replay", () => {
  const published: Event[] = [];
  let clock = 1800000000000;
  const publisher = new RelayGuestPublisher({ publish: (event: Event) => { published.push(event); } }, generateSecretKey(), "owner:server", { warn() {} }, () => clock);
  const presence = new GuestPresence(() => "room", publisher, { minEdgeGapMs: 220, repeatMs: 3000, rosterDebounceMs: 400, rosterRefreshMs: 120000, now: () => clock });
  presence.join("c", { id: "7", name: "u", avatar: "", selfMute: false, selfDeaf: false });
  for (let i = 0; i < 400; i += 1) { presence.setSpeaking("7", i % 2 === 0); presence.tick(); clock += 1; }
  for (let i = 0; i < 200; i += 1) { clock += 20; presence.setSpeaking("7", i % 2 === 0); presence.tick(); }
  assert.ok(worstPerSecond(published, "7") <= 5, "worst " + String(worstPerSecond(published, "7")));
  presence.stop();
  publisher.stop();
});

test("queued speaking edges coalesce to the latest state per user and stale ones are dropped", () => {
  const key = generateSecretKey();
  let clock = 1000000;
  const sent: Event[] = [];
  const gate = new PublishGate({ burst: 1, perMinute: 60, now: () => clock, ephemeralTtlMs: 5000 });
  const edge = (user: string, on: boolean, ms: number) => finalizeEvent({ kind: 20043, created_at: Math.floor(ms / 1000), tags: [["r", "room"], ["u", user], ["s", on ? "1" : "0"], ["ms", String(ms)]], content: "" }, key);
  gate.submit(edge("1", true, clock), (event) => sent.push(event));
  for (let i = 0; i < 50; i += 1) gate.submit(edge("1", i % 2 === 0, clock + i), (event) => sent.push(event));
  gate.submit(edge("2", true, clock), (event) => sent.push(event));
  assert.equal(gate.stats().depth, 2, "queued edges were not coalesced per user");
  assert.notEqual(replaceableKey(edge("1", true, 1)), replaceableKey(edge("2", true, 1)));
  clock += 6000;
  gate.drain();
  assert.equal(gate.stats().depth, 0);
  assert.ok(gate.stats().droppedStale >= 2, "stale queued edges were flushed instead of dropped");
});
