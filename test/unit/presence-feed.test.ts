import test from "node:test";
import assert from "node:assert/strict";
import type { Event, Filter } from "nostr-tools";
import { PresenceFeed, sharePresence, type SharablePool } from "../../src/voice/presence-feed.js";

const event = (pubkey: string, at: number): Event => ({ id: pubkey + String(at), pubkey, created_at: at, kind: 30078, tags: [["d", "zellous-voice:room"]], content: "{}", sig: "" });
const filters: Filter[] = [{ kinds: [30078], "#d": ["zellous-voice:room"] }];
const tick = () => new Promise<void>((done) => setImmediate(done));

function pool() {
  const calls: string[] = [];
  const made: SharablePool = { subscribe: (id) => { calls.push("REQ " + id); return id; }, unsubscribe: (id) => { calls.push("CLOSE " + id); } };
  return { made, calls };
}

test("a covered room is fed from the shared subscription: held events first, then new ones, and no second REQ", async () => {
  const feed = new PresenceFeed();
  feed.cover(["zellous-voice:room"]);
  feed.publish("zellous-voice:room", event("a", 2));
  feed.publish("zellous-voice:room", event("a", 1));
  feed.publish("zellous-voice:room", event("b", 5));
  const { made, calls } = pool();
  sharePresence(made, () => feed);
  const seen: string[] = [];
  made.subscribe("voice-presence-room", filters, (item) => { seen.push(item.id); });
  await tick();
  feed.publish("zellous-voice:room", event("a", 9));
  assert.deepEqual(seen, ["a2", "b5", "a9"]);
  assert.deepEqual([calls.filter((call) => call.startsWith("REQ")), feed.shared], [[], 1]);
  made.unsubscribe("voice-presence-room");
  feed.publish("zellous-voice:room", event("a", 10));
  assert.deepEqual([seen.length, feed.shared], [3, 0]);
});

test("anything the shared subscription does not cover is asked of the relays as before", () => {
  const feed = new PresenceFeed();
  feed.cover(["zellous-voice:other"]);
  const { made, calls } = pool();
  sharePresence(made, () => feed);
  made.subscribe("voice-presence-room", filters, () => undefined);
  feed.cover(["zellous-voice:room"]);
  made.subscribe("voice-signals-room", filters, () => undefined);
  made.subscribe("voice-presence-room", [{ kinds: [30078], "#d": ["zellous-voice:room"], since: 1 }], () => undefined);
  made.subscribe("voice-presence-room", filters, () => undefined, () => undefined);
  made.unsubscribe("voice-signals-room");
  assert.deepEqual(calls, ["REQ voice-presence-room", "CLOSE voice-presence-room", "REQ voice-signals-room", "REQ voice-presence-room", "REQ voice-presence-room", "CLOSE voice-signals-room"]);
  const bare = pool();
  sharePresence(bare.made, () => null);
  bare.made.subscribe("voice-presence-room", filters, () => undefined);
  assert.deepEqual(bare.calls, ["REQ voice-presence-room"]);
});

test("a room joined before the watch is up moves to the shared subscription when the watch covers it, and back when it stops", async () => {
  const feed = new PresenceFeed();
  const { made, calls } = pool();
  sharePresence(made, () => feed);
  const seen: string[] = [];
  made.subscribe("voice-presence-room", filters, (item) => { seen.push(item.id); });
  assert.deepEqual([calls, feed.shared], [["REQ voice-presence-room"], 0]);
  feed.cover(["zellous-voice:room"]);
  feed.publish("zellous-voice:room", event("a", 3));
  await tick();
  assert.deepEqual([calls.at(-1), feed.shared, seen.includes("a3")], ["CLOSE voice-presence-room", 1, true]);
  feed.cover([]);
  assert.deepEqual([calls.at(-1), feed.shared], ["REQ voice-presence-room", 0]);
  made.unsubscribe("voice-presence-room");
  feed.cover(["zellous-voice:room"]);
  assert.deepEqual([calls.at(-1), feed.shared], ["CLOSE voice-presence-room", 0]);
});

test("a request for one relay only keeps that option through the wrapper", () => {
  const options: unknown[] = [];
  const pool: SharablePool = { subscribe: (id, _filters, _onEvent, _onEose, only) => { options.push(only); return id; }, unsubscribe: () => undefined };
  sharePresence(pool, () => null);
  pool.subscribe("policy-page-1", [{ kinds: [30078] }], () => undefined, () => undefined, { only: "wss://one" });
  pool.subscribe("voice-presence-room", [{ kinds: [30078], "#d": ["zellous-voice:room"] }], () => undefined, undefined, { only: "wss://two" });
  assert.deepEqual(options, [{ only: "wss://one" }, { only: "wss://two" }]);
});
