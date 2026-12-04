import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, verifyEvent } from "nostr-tools/pure";
import { policy } from "wireweave";
import { publicKeyHex } from "../../src/identity.js";
import { ZellousRules, type ZellousRoute } from "../../src/live/room-rules.js";

const ownerKey = generateSecretKey();
const botKey = generateSecretKey();
const owner = publicKeyHex(ownerKey);
const bot = publicKeyHex(botKey);
const server = owner + ":discord-1";
const channel = "1".repeat(18);
const NOW = Math.floor(Date.now() / 1000);

function rig(bridge: boolean, goodAsOf: number | null = null) {
  const grant = policy.botGrantTemplate({ state: policy.createState(server), issuer: owner, server, bot, name: "Helper", channels: ["room-" + channel], perMinute: 2, bridge, nonce: "n", now: (NOW - 100) * 1000 });
  const events = [finalizeEvent(grant, ownerKey), finalizeEvent(policy.botDeclaration({ server, bot, now: (NOW - 90) * 1000 }), botKey)];
  const state = policy.resolve({ events, server, verify: verifyEvent });
  const rules = new ZellousRules({ serverId: server, state: () => state, read: () => true, goodAsOf: () => goodAsOf, blocked: () => undefined });
  let serial = 0;
  const say = (at = NOW, route: ZellousRoute = "message", where = channel) => { serial += 1; return rules.refused({ id: "e" + serial, pubkey: bot, created_at: at, content: "hello", tags: [] }, where, route); };
  return { state, say };
}

test("a bot post crosses only when its grant says bridge", () => {
  const closed = rig(false);
  assert.equal(closed.state.bots.has(bot), true);
  assert.equal(policy.decide({ state: closed.state, subject: bot, permission: "send", channel: "room-" + channel }).allow, true, "the ordinary decision alone would carry it");
  assert.equal(closed.say(), "bot-not-bridged");
  const open = rig(true);
  assert.equal(open.say(), null);
  assert.equal(open.say(NOW, "message", "2".repeat(18)), "bot-not-bridged");
  assert.equal(open.say(NOW - 3600), "bot-not-bridged");
  assert.equal(open.say(NOW, "reaction"), "bot-post-only");
  assert.equal(open.say(NOW, "typing"), "bot-post-only");
});

test("a bot over its minute rate, or past the last good policy read, is not carried", () => {
  const open = rig(true);
  assert.deepEqual([open.say(NOW - 3), open.say(NOW - 2), open.say(NOW - 1), open.say(NOW + 70)], [null, null, "bot-rate", null]);
  assert.equal(rig(true, NOW - 30).say(NOW), "bot-not-granted");
  assert.equal(rig(true, NOW - 30).say(NOW - 40), null);
});
