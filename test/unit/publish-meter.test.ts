import assert from "node:assert/strict";
import test from "node:test";
import type { Event } from "nostr-tools";
import { parseDailyCaps, PublishMeter, publishCategory } from "../../src/publish-meter.js";

const event = (id: string, kind: number, d?: string): Event => ({ id, kind, tags: d ? [["d", d]] : [], content: "", pubkey: "", sig: "", created_at: 0 });
const frame = (value: Event) => JSON.stringify(["EVENT", value]);

test("events are named by what they are for", () => {
  assert.deepEqual(["zellous-voice:r", "zellous-rtc:r", "zellous-voice-guests:r", "zellous-voice-bridge-limits:r", "zellous-channels:s"].map((d) => publishCategory(event("a", 30078, d))), ["voice_presence", "voice_signal", "guest_roster", "voice_limits", "app_data"]);
  assert.deepEqual([42, 11, 1111, 5, 0, 20043, 20042].map((kind) => publishCategory(event("a", kind))), ["chat", "forum", "forum", "delete", "profile", "guest_speaking", "typing"]);
});

test("the meter counts frames per relay and each event once per kind, over an hour and a UTC day", () => {
  let at = 86400000 * 100 + 1000;
  const meter = new PublishMeter(() => at);
  meter.frame("wss://a.example/", frame(event("1", 42)));
  meter.frame("wss://b.example", frame(event("1", 42)));
  meter.frame("wss://a.example", JSON.stringify(["REQ", "x", {}]));
  at += 3700000;
  meter.frame("wss://a.example", frame(event("2", 42)));
  const rates = meter.rates();
  assert.deepEqual(rates.relays.map((relay) => [relay.url, relay.lastHour, relay.today]), [["wss://a.example", 1, 2], ["wss://b.example", 0, 1]]);
  assert.deepEqual(rates.kinds, [{ kind: "chat", lastHour: 1, today: 2 }]);
  at += 86400000;
  assert.deepEqual(meter.rates().relays, []);
});

test("a capped relay gets only lasting events, spread across the day and under nine tenths of its cap", () => {
  let at = 86400000 * 100;
  const meter = new PublishMeter(() => at);
  meter.configure(null, parseDailyCaps("wss://capped.example=2400"));
  assert.equal(meter.admits("wss://capped.example", event("x", 30078, "zellous-voice:r")), false);
  assert.equal(meter.admits("wss://free.example", event("x", 30078, "zellous-voice:r")), true);
  let sent = 0;
  for (let i = 0; i < 500; i += 1) if (meter.admits("wss://capped.example", event("c" + i, 42))) { meter.record("wss://capped.example", event("c" + i, 42)); sent += 1; }
  assert.equal(sent, 90);
  at += 86400000 - 1000;
  for (let i = 0; i < 5000; i += 1) if (meter.admits("wss://capped.example", event("d" + i, 42))) { meter.record("wss://capped.example", event("d" + i, 42)); sent += 1; }
  assert.equal(sent, 2160);
});

test("publishing leaves a relay that is over its cap out of that publish only", () => {
  const meter = new PublishMeter(() => 86400000 * 100);
  meter.configure(null, parseDailyCaps("wss://capped.example=1"));
  const relays = new Map<string, unknown>([["wss://capped.example", 1], ["wss://free.example", 2]]);
  const reached: string[][] = [];
  const pool = { relays, publish: (_event: unknown) => reached.push([...relays.keys()]) };
  meter.attach(pool);
  pool.publish(event("1", 42) as never);
  assert.deepEqual(reached, [["wss://free.example"]]);
  assert.equal(relays.size, 2);
});

test("a metered socket counts what is really sent", () => {
  const meter = new PublishMeter(() => 86400000 * 100);
  class Fake { url = "wss://a.example/"; out: unknown[] = []; send(data: unknown) { this.out.push(data); } }
  const Metered = meter.socket(Fake);
  assert.equal(meter.socket(Fake), Metered);
  assert.equal(meter.socket(Metered), Metered);
  const socket = new Metered();
  socket.send(frame(event("1", 7)));
  assert.equal(socket.out.length, 1);
  assert.equal(meter.rates().relays[0].today, 1);
});

test("a bad cap list is refused", () => {
  assert.throws(() => parseDailyCaps("purplerelay.com=2000"));
  assert.throws(() => parseDailyCaps("wss://a.example=0"));
});
