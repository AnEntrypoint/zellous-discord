import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";
import { emptyVoiceProof, voiceReadiness } from "../../src/voice/readiness.js";

const base = { DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "" };

test("zero tokens stay honestly degraded", function() {
  const readiness = voiceReadiness(loadConfig(base), emptyVoiceProof());
  assert.equal(readiness.complete, false);
  assert.equal(readiness.voiceReflectionComplete, false);
  assert.equal(readiness.reason, "VOICE_POOL_ABSENT");
});

test("one token is a sufficient voice pool that stays degraded until frames flow", function() {
  const config = loadConfig({ ...base, DISCORD_PRIVILEGED_INTENTS: "true", DISCORD_VOICE_TOKENS: "token-a" });
  const readiness = voiceReadiness(config, emptyVoiceProof());
  assert.equal(readiness.voiceTokenCount, 1);
  assert.equal(readiness.voicePoolState, "ready");
  assert.equal(readiness.reason, "VOICE_FRAMES_UNPROVEN");
  assert.notEqual(readiness.reason, "VOICE_POOL_ABSENT");
  assert.equal(readiness.voiceReflectionComplete, false);
});

test("token count alone never proves voice reflection", function() {
  const config = loadConfig({ ...base, DISCORD_PRIVILEGED_INTENTS: "true", DISCORD_VOICE_TOKENS: "token-a,token-b" });
  const readiness = voiceReadiness(config, emptyVoiceProof());
  assert.equal(readiness.complete, false);
  assert.equal(readiness.reason, "VOICE_FRAMES_UNPROVEN");
});

test("complete voice requires one identity, frames and both directions and allows a mix", function() {
  const config = loadConfig({ ...base, DISCORD_PRIVILEGED_INTENTS: "true", DISCORD_VOICE_TOKENS: "token-a" });
  assert.equal(voiceReadiness(config, { identityCount: 1, frameCount: 2, discordToZellousFrames: 2, zellousToDiscordFrames: 0, discordToZellousAudible: 2, zellousToDiscordAudible: 0, mixedAudio: true }).complete, false);
  const readiness = voiceReadiness(config, { identityCount: 1, frameCount: 2, discordToZellousFrames: 1, zellousToDiscordFrames: 1, discordToZellousAudible: 1, zellousToDiscordAudible: 1, mixedAudio: true });
  assert.equal(readiness.complete, true);
  assert.equal(readiness.voiceReflectionComplete, true);
});

test("tokens that all probe unusable report an unusable pool and stay incomplete", function() {
  const config = loadConfig({ ...base, DISCORD_PRIVILEGED_INTENTS: "true", DISCORD_VOICE_TOKENS: "token-a,token-b" });
  const readiness = voiceReadiness(config, { identityCount: 1, frameCount: 4, discordToZellousFrames: 2, zellousToDiscordFrames: 2, discordToZellousAudible: 2, zellousToDiscordAudible: 2, mixedAudio: true }, 0);
  assert.equal(readiness.voicePoolState, "unusable");
  assert.equal(readiness.reason, "VOICE_TOKENS_UNUSABLE");
  assert.equal(readiness.complete, false);
  assert.equal(voiceReadiness(config, emptyVoiceProof(), 1).voicePoolState, "ready");
});

test("voice is incomplete when frames cross both ways but no decoded audio energy was heard", () => {
  const config = loadConfig({ ...base, DISCORD_VOICE_TOKENS: "token-a", DISCORD_PRIVILEGED_INTENTS: "true" });
  const silent = { identityCount: 1, frameCount: 4, discordToZellousFrames: 2, zellousToDiscordFrames: 2, discordToZellousAudible: 0, zellousToDiscordAudible: 2, mixedAudio: true };
  assert.equal(voiceReadiness(config, silent).complete, false);
  assert.equal(voiceReadiness(config, { ...silent, discordToZellousAudible: 1 }).complete, true);
});

test("voice reason names the silent direction and reads proven when complete", () => {
  const config = loadConfig({ ...base, DISCORD_VOICE_TOKENS: "token-a", DISCORD_PRIVILEGED_INTENTS: "true" });
  const crossing = { identityCount: 1, frameCount: 4, discordToZellousFrames: 2, zellousToDiscordFrames: 2, discordToZellousAudible: 0, zellousToDiscordAudible: 0, mixedAudio: true };
  assert.equal(voiceReadiness(config, crossing).reason, "VOICE_AUDIO_SILENT");
  assert.equal(voiceReadiness(config, { ...crossing, zellousToDiscordAudible: 1 }).reason, "VOICE_AUDIO_SILENT_DISCORD_TO_ZELLOUS");
  assert.equal(voiceReadiness(config, { ...crossing, discordToZellousAudible: 1 }).reason, "VOICE_AUDIO_SILENT_ZELLOUS_TO_DISCORD");
  const proven = voiceReadiness(config, { ...crossing, discordToZellousAudible: 1, zellousToDiscordAudible: 1 });
  assert.equal(proven.reason, "VOICE_AUDIO_PROVEN");
  assert.equal(proven.complete, true);
});

test("the voice verdict does not depend on privileged intents", () => {
  const frames = { identityCount: 0, frameCount: 4, discordToZellousFrames: 2, zellousToDiscordFrames: 2, discordToZellousAudible: 1, zellousToDiscordAudible: 1, mixedAudio: false };
  for (const flag of ["true", "false"]) {
    const config = loadConfig({ ...base, DISCORD_VOICE_TOKENS: "token-a", DISCORD_PRIVILEGED_INTENTS: flag });
    const readiness = voiceReadiness(config, frames);
    assert.equal(readiness.complete, true);
    assert.equal(readiness.reason, "VOICE_AUDIO_PROVEN");
  }
});
