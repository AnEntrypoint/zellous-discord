import assert from "node:assert/strict";
import test from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { policy } from "wireweave";
import { moderatorCheck, type PolicySource } from "../../src/voice/moderation.js";

test("moderation authority comes from the pinned policy engine: rank and permission, never against the owner", () => {
  const owner = generateSecretKey();
  const ownerHex = getPublicKey(owner);
  const [admin, moderator, member] = ["a", "b", "c"].map((letter) => letter.repeat(64));
  const serverId = ownerHex + ":roles";
  const store = new policy.PolicyStore({ relayPool: { subscribe: () => undefined, unsubscribe: () => undefined, publish: () => undefined, addEventListener: () => undefined } });
  store.ingest(serverId, finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [admin], mods: [moderator], editors: [] }) }, owner));
  const may = moderatorCheck(store as unknown as PolicySource, serverId);
  assert.equal(may(ownerHex, member!, "vmod"), true);
  assert.equal(may(admin!, member!, "ban"), true);
  assert.equal(may(admin!, moderator!, "kick"), true);
  assert.equal(may(moderator!, member!, "vmod"), true);
  assert.equal(may(moderator!, admin!, "vmod"), false);
  assert.equal(may(moderator!, member!, "ban"), false);
  assert.equal(may(member!, moderator!, "vmod"), false);
  assert.equal(may(admin!, ownerHex, "vmod"), false);
  assert.equal(may(ownerHex, ownerHex, "ban"), false);
  assert.equal(may(ownerHex, member!, "unknown-action"), false);
});
