import assert from "node:assert/strict";
import test from "node:test";
import type { Event } from "nostr-tools";
import { PublishGate } from "../../src/publish-gate.js";

const event = (id: string, d: string): Event => ({ id, kind: 30078, pubkey: "p", created_at: 1, content: "", sig: "", tags: [["d", d]] });

test("voice signalling leaves the publish queue before other events", () => {
  let now = 0;
  const gate = new PublishGate({ burst: 1, perMinute: 60, now: () => now });
  const sent: string[] = [];
  const send = (item: Event) => { sent.push(item.id); };
  for (const [id, d] of [["first", "other:1"], ["bulk", "other:2"], ["offer", "zellous-rtc:r:a:b:offer:sdp"], ["presence", "zellous-voice:r"]]) gate.submit(event(id!, d!), send);
  for (let step = 0; step < 3; step += 1) { now += 1000; gate.drain(); }
  assert.deepEqual(sent, ["first", "offer", "presence", "bulk"]);
});
