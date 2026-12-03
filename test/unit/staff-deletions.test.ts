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
  const staff = new StaffDeletions({ serverId: server, pool: { subscribe: (id: string, _filters: Filter[], onEvent: (event: Event) => void) => { asked.push(id); deliver = onEvent; }, unsubscribe: () => undefined } });
  staff.start();
  return { staff, asked, deliver: (event: Event) => deliver(event), settle: () => new Promise((resolve) => setTimeout(resolve, 80)) };
}

test("a deletion is honoured only for someone the engine grants manage-messages", async () => {
  const r = rig();
  r.deliver(roles(owner, { admins: [getPublicKey(admin)], mods: [getPublicKey(moderator)] }));
  await r.settle();
  assert.equal(r.staff.may(getPublicKey(owner), "1"), true);
  assert.equal(r.staff.may(getPublicKey(admin), "1"), true);
  assert.equal(r.staff.may(getPublicKey(moderator), "1"), false);
  assert.equal(r.staff.may(getPublicKey(stranger), "1"), false);
  r.staff.close();
});

test("a roles event from someone who is not the owner grants nothing", async () => {
  const r = rig();
  r.deliver(roles(stranger, { admins: [getPublicKey(stranger)] }));
  await r.settle();
  assert.equal(r.staff.may(getPublicKey(stranger), "1"), false);
  r.staff.close();
});

test("a deletion that arrives before the roles is carried out once they arrive", async () => {
  const r = rig();
  let acted = 0;
  r.staff.deletion("k", getPublicKey(admin), "1", () => { acted += 1; });
  assert.equal(acted, 0);
  r.deliver(roles(owner, { admins: [getPublicKey(admin)] }));
  await r.settle();
  assert.equal(acted, 1);
  assert.ok(r.asked.every((id) => id.startsWith("policy-")), "the watch uses the prefix relay pools schedule first");
  r.staff.close();
});
