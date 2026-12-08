import assert from "node:assert/strict";
import { loadConfig, loadConfigFromEnvFile, BRIDGE_RELAYS, LIVE_WIREWEAVE_PIN, OWNER_HEX, REQUIRED_SERVER_ID } from "../dist/config.js";

const base = {
  DISCORD_TOKEN: "control-token",
  DISCORD_GUILD_ID: "367741339393327104",
  DISCORD_VOICE_TOKENS: ""
};

const config = loadConfig(base);
assert.deepEqual(config.nostrRelays, BRIDGE_RELAYS);
assert.equal(config.relaySource, "bridge-relay-set");
assert.equal(config.privilegedIntentsEnabled, false);
const hosted = Boolean(process.env.CI);
if (!hosted) {
  const live = loadConfigFromEnvFile();
  assert.equal(live.privilegedIntentsEnabled, true);
  assert.ok(live.voiceTokens.length >= 1, "the live configuration has no voice token");
}
assert.equal(LIVE_WIREWEAVE_PIN, "dbb2d714976c02e28ec7824494b2d51777632bf7");
assert.equal(OWNER_HEX, "988af764450d7128e20e8d31004efb717fd10abfd79e57224465863d81468711");
assert.equal(REQUIRED_SERVER_ID, OWNER_HEX + ":discord-367741339393327104");

const override = loadConfig({ ...base, ZELLOUS_RELAYS: "wss://one.example,wss://two.example" });
assert.deepEqual(override.nostrRelays, ["wss://one.example", "wss://two.example"]);
assert.equal(override.relaySource, "ZELLOUS_RELAYS");

const privileged = loadConfig({ ...base, DISCORD_PRIVILEGED_INTENTS: "true" });
assert.equal(privileged.privilegedIntentsEnabled, true);

console.log("CONFIG_CHECK_PASS relays=4 overrideRelays=2 defaultPrivilegedOptIn=false livePrivilegedOptIn=" + (hosted ? "skipped" : "true") + " liveVoiceToken=" + (hosted ? "skipped" : "true"));