import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import { policy } from "wireweave";
import { BridgeRole, type SignerKind } from "../../src/live/bridge-role.js";
import { RelayGuestPublisher } from "../../src/guests/publisher.js";
import { RoomLimitsPublisher } from "../../src/voice/room-limits.js";

const owner = generateSecretKey();
const stranger = generateSecretKey();
const stateKey = generateSecretKey();
const voicePubkey = getPublicKey(generateSecretKey());
const serverId = getPublicKey(owner) + ":throwaway";

let clock = Math.floor(Date.now() / 1000) - 100;
const record = (key: Uint8Array, d: string, content: unknown): Event => finalizeEvent({ kind: 30078, created_at: (clock += 1), tags: [["d", d], ["s", serverId]], content: JSON.stringify(content) }, key);
const member = (key: Uint8Array, who: string, roles: string[]): Event => record(key, "zellous-member:" + serverId + ":" + who, { roles });

function harness(ownerKey: Uint8Array | null) {
  const subscriptions = new Map<string, (event: Event) => void>();
  const pool = { subscribe: (id: string, _filters: unknown, onEvent: (event: Event) => void) => { subscriptions.set(id, onEvent); }, unsubscribe: (id: string) => { subscriptions.delete(id); } };
  const store = new policy.PolicyStore({ relayPool: pool });
  const logs: Array<[string, string]> = [];
  const role = new BridgeRole({ serverId, stateKey, ownerKey, voicePubkey, store, pool, voiceRooms: () => [{ name: "General", channelId: "room-1" }], log: (level, message) => { logs.push([level, message]); } });
  const switches: SignerKind[] = [];
  role.onSigner((_key, kind) => switches.push(kind));
  role.start();
  const deliver = async (event: Event): Promise<void> => {
    for (const handler of subscriptions.values()) handler(event);
    await new Promise((resolve) => setTimeout(resolve, 60));
  };
  return { role, deliver, switches, logs };
}

test("the owner key signs until the owner assigns the role, and again after the owner removes it", async () => {
  const { role, deliver, switches } = harness(owner);
  assert.equal(role.signingWith(), "owner");
  assert.equal(role.report().statePublishing.standing, "not-assigned");
  await deliver(member(owner, getPublicKey(stateKey), ["bridge"]));
  assert.equal(role.signingWith(), "role");
  assert.equal(role.report().signerPublicKey, getPublicKey(stateKey));
  assert.deepEqual(role.features(), []);
  await deliver(member(owner, getPublicKey(stateKey), []));
  assert.equal(role.signingWith(), "owner");
  assert.match(role.report().statePublishing.reason, /removed/);
  assert.deepEqual(switches, ["role", "owner"]);
  role.close();
});

test("a role given by anyone but the owner is refused out loud", async () => {
  const { role, deliver, logs } = harness(owner);
  await deliver(record(owner, "zellous-roles:" + serverId, { admins: [getPublicKey(stranger)], mods: [] }));
  await deliver(member(stranger, getPublicKey(stateKey), ["bridge"]));
  assert.equal(role.signingWith(), "owner");
  assert.equal(role.report().statePublishing.standing, "refused");
  assert.match(role.report().statePublishing.reason, /only the owner/);
  assert.ok(role.features().includes("bridge-role-refused"));
  assert.ok(logs.some(([level, message]) => level === "warn" && message === "bridge role refused"));
  role.close();
});

test("a banned bridge key is refused, and without an owner key nothing signs and health says so", async () => {
  const { role, deliver } = harness(null);
  assert.equal(role.signingWith(), "none");
  assert.ok(role.features().includes("bridge-state-unsigned"));
  await deliver(member(owner, getPublicKey(stateKey), ["bridge"]));
  assert.equal(role.signingWith(), "role");
  await deliver(record(owner, "zellous-ban:" + serverId + ":" + getPublicKey(stateKey), { action: "ban" }));
  assert.equal(role.signingWith(), "none");
  assert.equal(role.report().statePublishing.standing, "refused");
  assert.equal(role.samples().find((item) => item.name === "bridge.role_blocked")?.value, 1);
  role.close();
});

test("a channel override that shuts the voice key out of a bridged room is listed", async () => {
  const { role, deliver } = harness(owner);
  await deliver(record(owner, "zellous-override:" + serverId + ":room-1:everyone", { deny: ["voice-speak"], allow: [] }));
  assert.deepEqual(role.report().voice.refusedRooms.map((room) => [room.name, room.permission]), [["General", "voice-speak"]]);
  assert.ok(role.features().includes("bridge-voice-refused"));
  role.close();
});

test("publishers move to the new signer at once and stay silent without one", () => {
  const sent: Event[] = [];
  const pool = { publish: (event: Event) => { sent.push(event); } };
  const guests = new RelayGuestPublisher(pool, null, serverId, { warn: () => undefined });
  const limits = new RoomLimitsPublisher(pool, owner, serverId, () => undefined);
  guests.roster("room", []);
  guests.edge("room", "1", true);
  assert.equal(sent.length, 0);
  guests.resign(stateKey);
  assert.equal(sent.at(-1)?.pubkey, getPublicKey(stateKey));
  assert.equal(limits.offer("room", { v: 1 }), true);
  assert.equal(limits.offer("room", { v: 1 }), false);
  limits.resign(stateKey);
  assert.equal(limits.offer("room", { v: 1 }), true);
  assert.equal(sent.at(-1)?.pubkey, getPublicKey(stateKey));
  assert.ok(sent.at(-1)!.created_at > sent.at(-2)!.created_at);
  assert.ok(sent.every((event) => verifyEvent(event)));
  guests.stop();
});

test("screening on with the voice key not admitted is said out loud until the owner admits it", async () => {
  const { role, deliver } = harness(owner);
  assert.equal(role.report().voice.screening, "off");
  await deliver(record(owner, "zellous-rules:" + serverId, { screening: { since: clock - 10 } }));
  assert.equal(role.report().voice.screening, "voice-key-not-admitted");
  assert.ok(role.features().includes("bridge-voice-not-admitted"));
  assert.equal(role.samples().find((sample) => sample.name === "bridge.role_voice_unadmitted")?.value, 1);
  await deliver(record(owner, "zellous-admit:" + serverId + ":" + voicePubkey, { admitted: true }));
  assert.equal(role.report().voice.screening, "admitted");
  assert.ok(!role.features().includes("bridge-voice-not-admitted"));
  role.close();
});
