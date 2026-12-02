import assert from "node:assert/strict";
import test from "node:test";
import { GatewayIntentBits } from "discord.js";
import { BASE_INTENTS } from "../../src/adapters/discord.js";
import { DirectHints, isDirect } from "../../src/live/direct.js";
import { BRIDGED_ABOUT, discordProfileEvent } from "../../src/live/source.js";
import { generateSecretKey } from "nostr-tools/pure";

test("a direct message gets one hint a day and only direct messages count", () => {
  let at = 1000;
  const hints = new DirectHints(() => at);
  assert.equal(hints.claim("7"), true);
  assert.equal(hints.claim("7"), false);
  assert.equal(hints.claim("8"), true);
  at += 24 * 60 * 60 * 1000;
  assert.equal(hints.claim("7"), true);
  assert.equal(isDirect({ guildId: null }), true);
  assert.equal(isDirect({ guildId: "1" }), false);
  assert.equal(isDirect({}), false);
  assert.ok(BASE_INTENTS.includes(GatewayIntentBits.DirectMessages));
});

test("a bridged Discord profile says that direct messages are not delivered", () => {
  assert.equal(JSON.parse(discordProfileEvent(generateSecretKey(), "Ann").content).about, BRIDGED_ABOUT);
});
