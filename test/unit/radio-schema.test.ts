import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { canPlayClip, checkRadioEvent, parseClips, parseHidden, parseRadioContent, RolesView } from "../../src/radio/schema.js";
import { checkStreamUrl, isPrivateAddress } from "../../src/radio/net.js";

const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);
const serverId = owner + ":discord-1";
const adminKey = generateSecretKey();
const admin = getPublicKey(adminKey);
const memberKey = generateSecretKey();
const member = getPublicKey(memberKey);
const rooms = new Map([["zellousaaaaaaaaaaaaaaaa", "General"]]);
const now = Math.floor(Date.now() / 1000);

function radio(key: Uint8Array, content: unknown, overrides: { d?: string; s?: string; at?: number } = {}) {
  return finalizeEvent({ kind: 30078, created_at: overrides.at ?? now, tags: [["d", overrides.d ?? "zellous-radio:zellousaaaaaaaaaaaaaaaa"], ["s", overrides.s ?? serverId]], content: JSON.stringify(content) }, key);
}

function rolesWith(admins: string[]): RolesView {
  const roles = new RolesView(serverId);
  assert.equal(roles.apply(finalizeEvent({ kind: 30078, created_at: now - 10, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins, mods: [] }) }, ownerKey)), true);
  return roles;
}

const good = { v: 1, on: true, url: "https://radio.example/stream.mp3", name: "Example", volume: 0.5 };

test("owner-signed radio config is accepted and carries the config", () => {
  const verdict = checkRadioEvent(radio(ownerKey, good), serverId, rooms, new RolesView(serverId), now);
  assert.equal(verdict.ok, true);
  if (verdict.ok) { assert.equal(verdict.config.volume, 0.5); assert.equal(verdict.roomId, "zellousaaaaaaaaaaaaaaaa"); }
});

test("admin named by an owner-signed roles event is accepted, a member is not", () => {
  const roles = rolesWith([admin]);
  assert.equal(checkRadioEvent(radio(adminKey, good), serverId, rooms, roles, now).ok, true);
  const verdict = checkRadioEvent(radio(memberKey, good), serverId, rooms, roles, now);
  assert.deepEqual(verdict, { ok: false, reason: "NOT_ADMIN" });
});

test("a roles event not signed by the owner or a current admin is ignored", () => {
  const roles = new RolesView(serverId);
  const forged = finalizeEvent({ kind: 30078, created_at: now, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [member], mods: [] }) }, memberKey);
  assert.equal(roles.apply(forged), false);
  assert.equal(checkRadioEvent(radio(memberKey, good), serverId, rooms, roles, now).ok, false);
});

test("an admin cannot widen the admin set but can keep it unchanged", () => {
  const roles = rolesWith([admin]);
  const widen = finalizeEvent({ kind: 30078, created_at: now, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [admin, member], mods: [] }) }, adminKey);
  assert.equal(roles.apply(widen), false);
  const same = finalizeEvent({ kind: 30078, created_at: now + 1, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [admin], mods: [member] }) }, adminKey);
  assert.equal(roles.apply(same), true);
  assert.equal(roles.isMod(member), true);
});

test("wrong server tag, unknown room, future timestamp, bad content and a tampered signature are all refused", () => {
  const roles = new RolesView(serverId);
  assert.equal(checkRadioEvent(radio(ownerKey, good, { s: owner + ":other" }), serverId, rooms, roles, now).ok, false);
  assert.equal(checkRadioEvent(radio(ownerKey, good, { d: "zellous-radio:zellousbbbbbbbbbbbbbbbb" }), serverId, rooms, roles, now).ok, false);
  assert.equal(checkRadioEvent(radio(ownerKey, good, { at: now + 4000 }), serverId, rooms, roles, now).ok, false);
  assert.equal(checkRadioEvent(radio(ownerKey, { ...good, volume: 3 }), serverId, rooms, roles, now).ok, false);
  assert.equal(checkRadioEvent(radio(ownerKey, { ...good, v: 2 }), serverId, rooms, roles, now).ok, false);
  assert.equal(checkRadioEvent(radio(ownerKey, { ...good, url: "file:///etc/passwd" }), serverId, rooms, roles, now).ok, false);
  const tampered = radio(ownerKey, good);
  tampered.content = JSON.stringify({ ...good, url: "https://evil.example/x" });
  assert.deepEqual(checkRadioEvent(tampered, serverId, rooms, roles, now), { ok: false, reason: "SIGNATURE" });
});

test("radio content parsing", () => {
  assert.equal(parseRadioContent(JSON.stringify({ ...good, url: "" }))?.url, "");
  assert.equal(parseRadioContent("not json"), null);
  assert.equal(parseRadioContent(JSON.stringify({ ...good, on: "yes" })), null);
  assert.equal(parseRadioContent(JSON.stringify({ ...good, name: "x".repeat(200) }))?.name.length, 32);
});

test("clips: limits, allow rules, hide list parsing", () => {
  const sha = "a".repeat(64);
  const clip = { id: "boom", name: "Boom", url: "https://blob.example/x", sha256: sha, bytes: 1000, durMs: 900, order: 0, allow: "all" };
  const clips = parseClips(JSON.stringify({ v: 1, clips: [clip, { ...clip, id: "bad id" }, { ...clip, id: "big", bytes: 2000000 }, { ...clip, id: "long", durMs: 20000 }, { ...clip, id: "who", allow: "everyone" }, { ...clip, id: "arr", allow: [member, "nothex"] }] }));
  assert.deepEqual(clips?.map((item) => item.id), ["boom", "arr"]);
  assert.deepEqual(clips?.[1].allow, [member]);
  const vols = parseClips(JSON.stringify({ v: 1, clips: [{ ...clip, id: "v1", volume: 0.5 }, { ...clip, id: "v2", volume: 0.01 }, { ...clip, id: "v3", volume: 2 }, { ...clip, id: "v1", name: "dup" }, { ...clip, id: "ctl", name: "a\u0007b" }] }));
  assert.deepEqual(vols?.map((item) => [item.id, item.volume, item.name]), [["v1", 0.5, "Boom"], ["ctl", 1, "ab"]]);
  const arrays = parseClips(JSON.stringify({ v: 1, clips: [{ ...clip, id: "e1", allow: [] }, { ...clip, id: "e2", allow: ["nothex", 3] }, { ...clip, id: "e3", allow: [member] }] }));
  assert.deepEqual(arrays?.map((item) => [item.id, item.allow]), [["e1", "admins"], ["e2", "admins"], ["e3", [member]]]);
  const urls = parseClips(JSON.stringify({ v: 1, clips: [{ ...clip, id: "u1", url: "http://blob.example/x" }, { ...clip, id: "u2", url: "http://127.0.0.1:9/x" }, { ...clip, id: "u3", url: "http://localhost/x" }, { ...clip, id: "u4", url: "ftp://blob.example/x" }] }));
  assert.deepEqual(urls?.map((item) => item.id), ["u2", "u3"]);
  assert.deepEqual(parseHidden(JSON.stringify({ v: 1, hidden: [owner + ":boom", "junk"] })), [owner + ":boom"]);
  const roles = rolesWith([admin]);
  const base = { author: owner, allow: "all" as const };
  assert.equal(canPlayClip({ ...base, allow: "admins" }, { kind: "zellous", pubkey: member }, roles), false);
  assert.equal(canPlayClip({ ...base, allow: "admins" }, { kind: "zellous", pubkey: admin }, roles), true);
  assert.equal(canPlayClip({ ...base, allow: "mods" }, { kind: "zellous", pubkey: member }, roles), false);
  assert.equal(canPlayClip({ ...base, allow: [member] }, { kind: "zellous", pubkey: member }, roles), true);
  assert.equal(canPlayClip({ ...base, allow: [member] }, { kind: "zellous", pubkey: admin }, roles), true);
  assert.equal(canPlayClip({ author: member, allow: "admins" }, { kind: "zellous", pubkey: member }, roles), true);
  assert.equal(canPlayClip({ ...base, allow: "all" }, { kind: "discord", userId: "1" }, roles), true);
  assert.equal(canPlayClip({ ...base, allow: "mods" }, { kind: "discord", userId: "1" }, roles), false);
  assert.equal(canPlayClip({ ...base, allow: [member] }, { kind: "discord", userId: "1" }, roles), false);
});

test("private and loopback stream addresses are refused unless allowed", async () => {
  for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "0.0.0.0"]) assert.equal(isPrivateAddress(address), true, address);
  for (const address of ["8.8.8.8", "93.184.216.34", "2606:4700::1111"]) assert.equal(isPrivateAddress(address), false, address);
  assert.equal(await checkStreamUrl("http://127.0.0.1:8000/x", false), "URL_PRIVATE_ADDRESS");
  assert.equal(await checkStreamUrl("http://127.0.0.1:8000/x", true), null);
  assert.equal(await checkStreamUrl("https://user:pw@radio.example/x", false), "URL_CREDENTIALS");
  assert.equal(await checkStreamUrl("ftp://radio.example/x", false), "URL_SCHEME");
  assert.equal(await checkStreamUrl("https://radio.example/x", false, async () => ["10.0.0.5"]), "URL_PRIVATE_ADDRESS");
  assert.equal(await checkStreamUrl("https://radio.example/x", false, async () => ["93.184.216.34", "10.0.0.5"]), "URL_PRIVATE_ADDRESS");
  assert.equal(await checkStreamUrl("https://radio.example/x", false, async () => ["93.184.216.34"]), null);
  assert.equal(await checkStreamUrl("https://nope.example/x", false, async () => { throw new Error("nx"); }), "URL_UNRESOLVED");
});
