import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event, Filter } from "nostr-tools";
import { StaffDeletions } from "../../src/live/staff-deletions.js";

const owner = generateSecretKey();
const admin = generateSecretKey();
const moderator = generateSecretKey();
const stranger = generateSecretKey();
const server = getPublicKey(owner) + ":test";

function roles(secret: Uint8Array, body: Record<string, string[]>): Event {
  return finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-roles:" + server]], content: JSON.stringify(body) }, secret);
}

function rig() {
  const asked: string[] = [];
  let deliver: (event: Event) => void = () => undefined;
  const clock = { now: Date.now(), answering: true };
  const staff = new StaffDeletions({ serverId: server, relays: 3, now: () => clock.now, pool: { subscribe: (id: string, _filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void) => { if (id.startsWith("zdb-policy-read-")) { if (clock.answering) for (const url of ["a", "b", "c"]) onEose?.(url); return; } asked.push(id); deliver = onEvent; }, unsubscribe: () => undefined } });
  staff.start();
  return { staff, asked, clock, deliver: (event: Event) => deliver(event), settle: () => new Promise((resolve) => setTimeout(resolve, 80)) };
}

test("a deletion is honoured only for someone the engine grants manage-messages", async () => {
  const r = rig();
  r.deliver(roles(owner, { admins: [getPublicKey(admin)], mods: [getPublicKey(moderator)] }));
  await r.settle();
  assert.equal(r.staff.may(getPublicKey(owner), "1", getPublicKey(stranger)), true);
  assert.equal(r.staff.may(getPublicKey(admin), "1", getPublicKey(stranger)), true);
  assert.equal(r.staff.may(getPublicKey(moderator), "1", getPublicKey(stranger)), false);
  assert.equal(r.staff.may(getPublicKey(stranger), "1", getPublicKey(stranger)), false);
  r.staff.close();
});

test("a roles event from someone who is not the owner grants nothing", async () => {
  const r = rig();
  r.deliver(roles(stranger, { admins: [getPublicKey(stranger)] }));
  await r.settle();
  assert.equal(r.staff.may(getPublicKey(stranger), "1", getPublicKey(stranger)), false);
  r.staff.close();
});

test("a deletion that arrives before the roles is carried out once they arrive", async () => {
  const r = rig();
  let acted = 0;
  r.staff.deletion("k", getPublicKey(admin), "1", getPublicKey(stranger), () => { acted += 1; });
  assert.equal(acted, 0);
  r.deliver(roles(owner, { admins: [getPublicKey(admin)] }));
  await r.settle();
  assert.equal(acted, 1);
  assert.ok(r.asked.every((id) => id.startsWith("policy-")), "the watch uses the prefix relay pools schedule first");
  r.staff.close();
});

test("deletions wait while the policy has not been read from a majority of relays, and run once it is", async () => {
  const r = rig();
  r.deliver(roles(owner, { admins: [getPublicKey(admin)], mods: [] }));
  await r.settle();
  r.clock.now += 59000;
  assert.equal(r.staff.reads.state(), "full");
  r.clock.now += 2000;
  r.clock.answering = false;
  assert.equal(r.staff.reads.state(), "reduced");
  assert.equal(r.staff.may(getPublicKey(admin), "1", getPublicKey(stranger)), false);
  let done = 0;
  r.staff.deletion("k", getPublicKey(admin), "1", getPublicKey(stranger), () => { done += 1; });
  r.clock.now += 60000;
  assert.equal(r.staff.reads.state(), "closed");
  assert.equal(done, 0);
  r.clock.answering = true;
  r.staff.reads.probe();
  assert.equal(r.staff.reads.state(), "full");
  assert.equal(done, 1);
  r.staff.close();
});

test("a read answered by less than a majority is not a good read", async () => {
  const staff = new StaffDeletions({ serverId: server, relays: 4, waitMs: 20, pool: { subscribe: (_id: string, _filters: Filter[], _onEvent: (event: Event) => void, onEose?: (url?: string) => void) => { onEose?.("a"); onEose?.("b"); }, unsubscribe: () => undefined } });
  staff.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(staff.reads.state(), "closed");
  assert.equal(staff.reads.report().relaysNeeded, 3);
  staff.close();
});

test("a deletion is refused when the author of the message outranks or equals the one deleting it", async () => {
  const r = rig();
  const second = generateSecretKey();
  r.deliver(roles(owner, { admins: [getPublicKey(admin), getPublicKey(second)], mods: [getPublicKey(moderator)] }));
  await r.settle();
  assert.equal(r.staff.may(getPublicKey(admin), "1", getPublicKey(moderator)), true);
  assert.equal(r.staff.may(getPublicKey(admin), "1", getPublicKey(second)), false);
  assert.equal(r.staff.may(getPublicKey(admin), "1", server.split(":")[0]), false);
  assert.equal(r.staff.may(server.split(":")[0], "1", getPublicKey(admin)), true);
  let done = 0;
  r.staff.deletion("k", getPublicKey(admin), "1", getPublicKey(second), () => { done += 1; });
  assert.equal(done, 0);
  r.staff.close();
});
