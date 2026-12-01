import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { AudioSettings } from "../../src/voice/audio-settings.js";
import { checkQualityEvent, parseQualityContent, QUALITY_PREFIX, QualityPolicy } from "../../src/voice/quality-policy.js";
import { RolesView } from "../../src/radio/schema.js";

const ownerKey = generateSecretKey(), adminKey = generateSecretKey(), modKey = generateSecretKey(), otherKey = generateSecretKey();
const owner = getPublicKey(ownerKey), admin = getPublicKey(adminKey), mod = getPublicKey(modKey);
const serverId = owner + ":discord-test";
const ROOM = "zellousroom000000000000";
const rooms = () => new Map([[ROOM, "room"]]);

function rolesWith(admins: string[], mods: string[]): RolesView {
  const view = new RolesView(serverId);
  assert.equal(view.apply(finalizeEvent({ kind: 30078, created_at: 1000, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins, mods, editors: [] }) }, ownerKey)), true);
  return view;
}

function quality(key: Uint8Array, body: Record<string, unknown>, created: number, room = ROOM, extra: string[][] = [["s", serverId]]) {
  return finalizeEvent({ kind: 30078, created_at: created, tags: [["d", QUALITY_PREFIX + room], ...extra], content: JSON.stringify({ v: 1, ts: created * 1000, ...body }) }, key);
}

test("content follows the pinned wireweave normaliser: clamp 8 to 510 kbit/s, stereo and fec on unless false, clear", () => {
  assert.deepEqual(parseQualityContent(JSON.stringify({ v: 1, bitrateKbps: 64 })), { policy: { bitrateKbps: 64, stereo: true, fec: true } });
  assert.deepEqual(parseQualityContent(JSON.stringify({ bitrateKbps: 3, stereo: false, fec: false })), { policy: { bitrateKbps: 8, stereo: false, fec: false } });
  assert.equal(parseQualityContent(JSON.stringify({ bitrateKbps: 9000 }))?.policy?.bitrateKbps, 510);
  assert.deepEqual(parseQualityContent(JSON.stringify({ clear: true })), { policy: null });
  assert.equal(parseQualityContent("nope"), null);
  assert.equal(parseQualityContent(JSON.stringify({ bitrateKbps: "high" })), null);
  assert.equal(parseQualityContent(JSON.stringify([1])), null);
});

test("only the owner or an admin may set a policy, in the right room, on the right server, with a good signature", () => {
  const roles = rolesWith([admin], [mod]);
  const ok = (key: Uint8Array, created = 2000) => checkQualityEvent(quality(key, { bitrateKbps: 64 }, created), serverId, rooms(), roles, 2000);
  assert.equal(ok(ownerKey).ok, true);
  assert.equal(ok(adminKey).ok, true);
  assert.deepEqual(ok(modKey), { ok: false, reason: "signer-not-admin" });
  assert.deepEqual(ok(otherKey), { ok: false, reason: "signer-not-admin" });
  assert.deepEqual(checkQualityEvent(quality(ownerKey, { bitrateKbps: 64 }, 2000, "zellousother"), serverId, rooms(), roles, 2000), { ok: false, reason: "unknown-room" });
  assert.deepEqual(checkQualityEvent(quality(ownerKey, { bitrateKbps: 64 }, 2000, ROOM, [["s", "x:y"]]), serverId, rooms(), roles, 2000), { ok: false, reason: "wrong-server" });
  assert.deepEqual(checkQualityEvent(quality(ownerKey, { bitrateKbps: 64 }, 2000 + 301), serverId, rooms(), roles, 2000), { ok: false, reason: "future" });
  const tampered = { ...quality(ownerKey, { bitrateKbps: 64 }, 2000), content: JSON.stringify({ v: 1, bitrateKbps: 510 }) };
  assert.deepEqual(checkQualityEvent(tampered, serverId, rooms(), roles, 2000), { ok: false, reason: "signature" });
  assert.deepEqual(checkQualityEvent(quality(ownerKey, { bitrateKbps: "x" }, 2000), serverId, rooms(), roles, 2000), { ok: false, reason: "content" });
  assert.equal(checkQualityEvent({ ...quality(ownerKey, { bitrateKbps: 64 }, 2000), kind: 1 }, serverId, rooms(), roles, 2000).ok, false);
});

function rig(roles: RolesView) {
  const audio = new AudioSettings(null);
  audio.setDiscordLimits(15500, 128000);
  let room: string | null = ROOM;
  let clock = 2_000_000;
  const policy = new QualityPolicy({ subscribe: () => undefined }, serverId, rooms, roles, () => room, audio, { info: () => undefined }, () => clock);
  return { audio, policy, setRoom: (next: string | null) => { room = next; policy.recompute(); }, advance: (ms: number) => { clock += ms; } };
}

test("the newest authorised event wins, a stranger cannot displace it, a later invalid event does not erase an earlier valid one", () => {
  const { audio, policy } = rig(rolesWith([admin], []));
  policy.observe(quality(ownerKey, { bitrateKbps: 64, stereo: false, fec: false }, 2000));
  assert.deepEqual([audio.effectiveEncode("d2z").bitrate, audio.effectiveEncode("d2z").forceMono, audio.effectiveEncode("d2z").fec, audio.effectiveEncode("d2z").source.bitrate], [64000, true, false, "policy"]);
  policy.observe(quality(adminKey, { bitrateKbps: 32 }, 2001));
  assert.equal(audio.effectiveEncode("d2z").bitrate, 32000);
  policy.observe(quality(otherKey, { bitrateKbps: 510 }, 2002));
  assert.equal(audio.effectiveEncode("d2z").bitrate, 32000);
  policy.observe(quality(adminKey, { bitrateKbps: 510 }, 2000 + 9999));
  assert.equal(audio.effectiveEncode("d2z").bitrate, 32000, "a future dated event erased the admin's valid one");
  policy.observe(quality(ownerKey, { clear: true }, 1999));
  assert.equal(audio.effectiveEncode("d2z").bitrate, 32000, "an older clear beat a newer admin policy");
  policy.observe(quality(adminKey, { clear: true }, 2004));
  assert.equal(audio.effectiveEncode("d2z").source.bitrate, "discord-limit");
  assert.equal(audio.effectiveEncode("d2z").bitrate, 128000);
});

test("events kept until the signer is known: a policy from a later-promoted admin applies once roles arrive", () => {
  const roles = new RolesView(serverId);
  const { audio, policy } = rig(roles);
  policy.observe(quality(adminKey, { bitrateKbps: 40 }, 2000));
  assert.equal(audio.effectiveEncode("d2z").source.bitrate, "discord-limit");
  roles.apply(finalizeEvent({ kind: 30078, created_at: 1500, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [admin], mods: [], editors: [] }) }, ownerKey));
  policy.rolesChanged();
  assert.equal(audio.effectiveEncode("d2z").bitrate, 40000);
});

test("the policy follows the room the bridge is in, applies to the Zellous mix only by default and can be switched off", () => {
  const { audio, policy, setRoom } = rig(rolesWith([admin], []));
  policy.observe(quality(ownerKey, { bitrateKbps: 96, stereo: true, fec: true }, 2000));
  assert.equal(audio.effectiveEncode("d2z").bitrate, 96000);
  assert.equal(audio.effectiveEncode("z2d").source.bitrate, "discord-limit");
  audio.patch({ roomPolicyApplyTo: "both" });
  assert.equal(audio.effectiveEncode("z2d").bitrate, 96000);
  audio.patch({ roomPolicyApplyTo: "off" });
  assert.equal(audio.effectiveEncode("d2z").source.bitrate, "discord-limit");
  audio.patch({ roomPolicyApplyTo: "zellous" });
  setRoom(null);
  assert.equal(audio.effectiveEncode("d2z").source.bitrate, "discord-limit");
  setRoom(ROOM);
  assert.equal(audio.effectiveEncode("d2z").bitrate, 96000);
  const health = policy.health() as { policyActive: boolean; policy: { bitrateKbps: number } };
  assert.equal(health.policyActive, true);
  assert.equal(health.policy.bitrateKbps, 96);
  assert.ok(policy.samples().some((sample) => sample.name === "audio.policy_active" && sample.value === 1));
});

test("without a policy the stereo and fec config values decide and show their source", () => {
  const audio = new AudioSettings(null);
  assert.deepEqual([audio.effectiveEncode("d2z").forceMono, audio.effectiveEncode("d2z").fec, audio.effectiveEncode("d2z").source.stereo], [false, true, "default"]);
  audio.patch({ opusStereo: false, opusFec: false });
  const effective = audio.effectiveEncode("d2z");
  assert.deepEqual([effective.forceMono, effective.fec, effective.source.stereo, effective.source.fec], [true, false, "setting", "setting"]);
});
