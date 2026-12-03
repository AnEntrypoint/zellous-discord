import test from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey } from "nostr-tools/pure";
import type { Event } from "nostr-tools/pure";
import { GuestPresence } from "../../src/guests/engine.js";
import { RelayGuestPublisher } from "../../src/guests/publisher.js";

function rig(heartbeatMs: number, emptyHeartbeatMs?: number) {
  const published: Event[] = [];
  let clock = 1800000000000;
  const publisher = new RelayGuestPublisher({ publish: (event: Event) => { published.push(event); } }, generateSecretKey(), "owner:server", { warn() {} }, () => clock, heartbeatMs, emptyHeartbeatMs);
  return { published, publisher, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

test("an empty room still gets a roster at start and a heartbeat at the interval", async () => {
  const r = rig(40, 40);
  const presence = new GuestPresence(() => null, r.publisher, { minEdgeGapMs: 220, repeatMs: 3000, rosterDebounceMs: 5, rosterRefreshMs: 120000, now: r.now }, () => ["zellousroomA", "zellousroomB"]);
  presence.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(r.published.length, 2);
  for (const event of r.published) assert.deepEqual(JSON.parse(event.content).guests, []);
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.ok(r.published.length >= 6, "heartbeat did not repeat for empty rooms: " + String(r.published.length));
  presence.stop();
  r.publisher.stop();
});

test("the roster age metric reads from the last roster and from start before any", () => {
  const r = rig(45000);
  assert.equal(r.publisher.rosterAgeMs(), 0);
  r.advance(200000);
  assert.equal(r.publisher.rosterAgeMs(), 200000);
  r.publisher.roster("zellousroomA", []);
  assert.equal(r.publisher.rosterAgeMs(), 0);
  r.advance(50000);
  assert.equal(r.publisher.samples().find((s) => s.name === "guests.roster_age_seconds")?.value, 50);
  r.publisher.stop();
});

test("an empty room beats slowly, a room with guests at the heartbeat, and each is overdue against its own interval", () => {
  const r = rig(45000, 600000);
  r.publisher.roster("zellousroomA", []);
  r.advance(500000);
  assert.equal(r.publisher.rosterOverdueMs(), 0);
  r.advance(200000);
  assert.equal(r.publisher.rosterOverdueMs(), 100000);
  r.publisher.roster("zellousroomA", [{ id: "1", name: "A", avatar: "", selfMute: false, selfDeaf: false, since: 1 }]);
  r.advance(145000);
  assert.equal(r.publisher.rosterOverdueMs(), 100000);
  r.publisher.stop();
});

test("republishAll marks every served room again", async () => {
  const r = rig(45000);
  const presence = new GuestPresence(() => null, r.publisher, { minEdgeGapMs: 220, repeatMs: 3000, rosterDebounceMs: 5, rosterRefreshMs: 120000, now: r.now }, () => ["zellousroomA"]);
  presence.republishAll();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(r.published.length, 1);
  r.publisher.stop();
});
