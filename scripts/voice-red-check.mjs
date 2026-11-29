import assert from "node:assert/strict";
import { join } from "node:path";
import { loadConfig, loadConfigFromEnvFile } from "../dist/config.js";
import { emptyVoiceProof, voiceReadiness } from "../dist/voice/readiness.js";
import { BridgeEchoStore } from "../dist/sync/echo.js";
import { scratchRoot } from "./lib/env.mjs";

function assertDegraded(config, proof) {
  const readiness = voiceReadiness(config, proof);
  assert.equal(readiness.complete, false);
  assert.equal(readiness.voiceReflectionComplete, false);
  assert.equal(readiness.degraded, true);
  assert.ok(readiness.reason);
  return readiness;
}

function assertEchoStore() {
  const store = new BridgeEchoStore(join(scratchRoot(), "zellous-discord", "voice-red-check"));
  store.rememberDiscord("discord-native-id");
  store.rememberZellous("zellous-native-id");
  store.rememberNonce("zdb-native-id");
  assert.equal(store.isDiscord("discord-native-id"), true);
  assert.equal(store.isZellous("zellous-native-id"), true);
  assert.equal(store.isNonce("zdb-native-id"), true);
  assert.equal(store.isDiscord("unrelated"), false);
}

function expectThrow(operation, label) {
  let threw = false;
  try { operation(); } catch { threw = true; }
  assert.ok(threw, label + " did not fail");
}

function selfTest() {
  expectThrow(function() { const config = loadConfigFromEnvFile(); const proof = { identityCount: 1, frameCount: 4, discordToZellousFrames: 4, zellousToDiscordFrames: 0, discordToZellousAudible: 4, zellousToDiscordAudible: 0, mixedAudio: true }; assert.equal(voiceReadiness(config, proof).complete, true); }, "one-direction claim");
  const one = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "token-a" });
  const oneReadiness = voiceReadiness(one, emptyVoiceProof());
  assert.equal(oneReadiness.reason, "VOICE_FRAMES_UNPROVEN");
  assert.equal(oneReadiness.voicePoolState, "ready");
  assert.notEqual(oneReadiness.reason, "VOICE_POOL_ABSENT");
  console.log("VOICE_RED_CHECK_SELF_TEST_PASS");
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const config = loadConfigFromEnvFile();
  const readiness = voiceReadiness(config, emptyVoiceProof());
  assert.equal(readiness.complete, false);
  assert.equal(readiness.voiceReflectionComplete, false);
  assert.equal(readiness.reason, "VOICE_FRAMES_UNPROVEN");
  assertEchoStore();
  console.log("VOICE_RED_CHECK_PASS reason=" + String(readiness.reason) + " voiceTokenCount=" + String(readiness.voiceTokenCount) + " voiceReflectionComplete=false");
}
