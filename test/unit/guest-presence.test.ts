import test from "node:test";
import assert from "node:assert/strict";
import { GuestPresence, GUEST_DEFAULTS, type Guest, type GuestInfo, type GuestPublisher } from "../../src/guests/engine.js";

function rig() {
  let clock = 1_000_000;
  const edges: Array<{ room: string; user: string; s: boolean; at: number }> = [];
  const rosters: Array<{ room: string; guests: Guest[] }> = [];
  const publisher: GuestPublisher = { roster: (room, guests) => rosters.push({ room, guests }), edge: (room, user, s) => edges.push({ room, user, s, at: clock }) };
  const guests = new GuestPresence((channel) => (channel === "c1" ? "roomA" : channel === "c2" ? "roomB" : null), publisher, { ...GUEST_DEFAULTS, now: () => clock });
  const info = (id: string, extra: Partial<GuestInfo> = {}): GuestInfo => ({ id, name: "User " + id, avatar: "https://cdn.example/" + id + ".png", selfMute: false, selfDeaf: false, ...extra });
  const advance = (ms: number) => { clock += ms; guests.tick(); };
  return { guests, edges, rosters, info, advance, now: () => clock };
}

test("a join publishes one roster with name, avatar and mute state after the debounce", () => {
  const { guests, rosters, info } = rig();
  guests.join("c1", info("1"));
  guests.join("c1", info("2", { selfMute: true }));
  guests.join("c3", info("9"));
  guests.publishDirty();
  assert.equal(rosters.length, 1);
  assert.deepEqual(rosters[0].guests.map((guest) => [guest.id, guest.name, guest.selfMute]), [["1", "User 1", false], ["2", "User 2", true]]);
});

test("a leave publishes the roster without the user and a stop edge if the ring was on", () => {
  const { guests, rosters, edges, info, advance } = rig();
  guests.join("c1", info("1"));
  guests.publishDirty();
  guests.setSpeaking("1", true);
  advance(300);
  guests.leave("1");
  assert.deepEqual(edges.map((edge) => edge.s), [true, false]);
  guests.publishDirty();
  assert.deepEqual(rosters[rosters.length - 1].guests, []);
});

test("speaking edges: start, repeat every 3 s while speaking, stop", () => {
  const { guests, edges, info, advance } = rig();
  guests.join("c1", info("1"));
  guests.setSpeaking("1", true);
  assert.equal(edges.length, 1);
  advance(2900);
  assert.equal(edges.length, 1);
  advance(200);
  assert.equal(edges.length, 2);
  assert.equal(edges[1].s, true);
  advance(3100);
  assert.equal(edges.length, 3);
  guests.setSpeaking("1", false);
  advance(250);
  assert.equal(edges[edges.length - 1].s, false);
});

test("a flapping speaker never exceeds 5 edges per second and ends in the right state", () => {
  const { guests, edges, info, advance } = rig();
  guests.join("c1", info("1"));
  for (let step = 0; step < 100; step += 1) { guests.setSpeaking("1", step % 2 === 0); advance(10); }
  guests.setSpeaking("1", false);
  advance(400);
  const times = edges.map((edge) => edge.at);
  for (const at of times) assert.ok(times.filter((time) => time >= at && time < at + 1000).length <= 5);
  assert.equal(edges[edges.length - 1].s, false);
  assert.ok(guests.edgesCoalesced > 0);
});

test("a muted or deafened user never shows a ring and an existing ring is cleared", () => {
  const { guests, edges, info, advance } = rig();
  guests.join("c1", info("1", { selfMute: true }));
  guests.setSpeaking("1", true);
  assert.equal(edges.length, 0);
  guests.join("c1", info("1"));
  guests.setSpeaking("1", true);
  advance(250);
  assert.equal(edges.length, 1);
  guests.join("c1", info("1", { selfMute: true }));
  advance(250);
  assert.deepEqual(edges.map((edge) => edge.s), [true, false]);
});

test("moving channels moves the guest between rooms and a user in an unbridged channel is ignored", () => {
  const { guests, rosters, info } = rig();
  guests.join("c1", info("1"));
  guests.join("c2", info("1"));
  guests.publishDirty();
  const byRoom = new Map(rosters.map((entry) => [entry.room, entry.guests.length]));
  assert.equal(byRoom.get("roomB"), 1);
  assert.equal(guests.guestsIn("roomA").length, 0);
  guests.join("c3", info("5"));
  assert.equal(guests.guestsIn("roomA").length + guests.guestsIn("roomB").length, 1);
});

test("a name or avatar change republishes the roster, an identical join does not", () => {
  const { guests, rosters, info } = rig();
  guests.join("c1", info("1"));
  guests.publishDirty();
  guests.join("c1", info("1"));
  guests.publishDirty();
  assert.equal(rosters.length, 1);
  guests.join("c1", { ...info("1"), name: "Renamed" });
  guests.publishDirty();
  assert.equal(rosters.length, 2);
  assert.equal(rosters[1].guests[0].name, "Renamed");
});

test("reconcile adds a missed join, fixes drifted flags and removes a missed leave, and does nothing when the roster already matches", () => {
  const { guests, rosters, info, advance } = rig();
  const base = info("1");
  const second = info("2");
  guests.join("c1", base);
  advance(500);
  guests.tick();
  guests.publishDirty();
  const before = rosters.length;
  assert.deepEqual(guests.reconcile([{ channelId: "c1", info: base }]), { joined: 0, left: 0, changed: 0 });
  guests.publishDirty();
  assert.equal(rosters.length, before, "an identical reconcile republished the roster");
  assert.deepEqual(guests.reconcile([{ channelId: "c1", info: base }, { channelId: "c1", info: second }]), { joined: 1, left: 0, changed: 0 });
  assert.deepEqual(guests.reconcile([{ channelId: "c1", info: { ...base, selfMute: true } }, { channelId: "c1", info: second }]), { joined: 0, left: 0, changed: 1 });
  assert.deepEqual(guests.reconcile([{ channelId: "c1", info: { ...base, selfMute: true } }]), { joined: 0, left: 1, changed: 0 });
  guests.publishDirty();
  const last = rosters[rosters.length - 1];
  assert.deepEqual(last.guests.map((guest) => [guest.id, guest.selfMute]), [["1", true]]);
  assert.deepEqual(guests.reconcile([]), { joined: 0, left: 1, changed: 0 });
  guests.publishDirty();
  assert.deepEqual(rosters[rosters.length - 1].guests, []);
  assert.equal(guests.reconcileJoined, 1);
  assert.equal(guests.reconcileLeft, 2);
  assert.equal(guests.reconcileChanged, 1);
});
