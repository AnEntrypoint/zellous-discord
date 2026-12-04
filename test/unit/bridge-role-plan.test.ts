import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { MOVES_TO_ROLE_KEY, planBridgeRole, renderPlan } from "../../src/live/bridge-role-plan.js";
import { dtag } from "../../src/nostr.js";

const owner = generateSecretKey();
const serverId = getPublicKey(owner) + ":discord-367741339393327104";
const statePubkey = getPublicKey(generateSecretKey());
const voicePubkey = getPublicKey(generateSecretKey());
const channelId = "room-" + "7".repeat(18);
const now = 1_800_000_000_000;
const event = (d: string, content: unknown) => finalizeEvent({ kind: 30078, created_at: now / 1000 - 100, tags: [["d", d], ["s", serverId]], content: JSON.stringify(content) }, owner);
const input = { serverId, statePubkey, voicePubkey, voiceRooms: [{ name: "lounge", channelId }], ownerKeyPresent: true, now };

test("the plan shows the signer moving to the role key and signs nothing", () => {
  const plan = planBridgeRole({ ...input, events: [] });
  assert.deepEqual([plan.signerNow, plan.signerAfter], ["owner", "role"]);
  assert.deepEqual(plan.moves, MOVES_TO_ROLE_KEY);
  assert.ok(plan.refusedNow.some((item) => item.permission === "publish-bridge-state"));
  assert.deepEqual(plan.refusedAfter, []);
  assert.ok(plan.statePublishing.gains.includes("bridge-channels"));
  assert.ok(plan.statePublishing.loses.includes("send"));
  assert.match(renderPlan(plan), /Dry run: nothing is published/);
});

test("a voice room that shuts the voice key out and a banned state key are named as refusals", () => {
  const closed = event(dtag("override", serverId, channelId + ":" + voicePubkey), { allow: [], deny: ["voice-speak"] });
  const plan = planBridgeRole({ ...input, events: [closed] });
  assert.deepEqual(plan.refusedAfter.map((item) => [item.key, item.permission, item.room]), [["voice", "voice-speak", "lounge"]]);
  const banned = planBridgeRole({ ...input, ownerKeyPresent: false, events: [event(dtag("ban", serverId, statePubkey), {})] });
  assert.deepEqual([banned.signerNow, banned.signerAfter], ["none", "none"]);
  assert.ok(banned.refusedAfter.some((item) => item.permission === "publish-bridge-state" && item.reason === "banned"));
});

test("an assignment not signed by the owner is not counted", () => {
  const forged = finalizeEvent({ kind: 30078, created_at: now / 1000 - 10, tags: [["d", dtag("member", serverId, statePubkey)], ["s", serverId]], content: JSON.stringify({ roles: ["bridge"] }) }, generateSecretKey());
  const impersonated = JSON.parse(JSON.stringify({ ...forged, pubkey: getPublicKey(owner) }));
  assert.equal(planBridgeRole({ ...input, events: [forged] }).signerNow, "owner");
  assert.equal(planBridgeRole({ ...input, events: [impersonated] }).signerNow, "owner");
});
