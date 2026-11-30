import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findSecretPattern } from "../dist/redaction.js";
import { scratchRoot } from "./lib/env.mjs";

const base = process.env.ZDBRIDGE_HEALTH_URL ?? "http://127.0.0.1:8789";
const windowMs = Number(process.env.VOICE_PROOF_MS ?? 30000);
const toneHz = Number(process.env.VOICE_PROOF_TONE_HZ ?? 0);
if (toneHz > 0 && process.env.LIVE_TONE_OK !== "1" && !process.argv.includes("--self-test")) { console.error("VOICE_PROOF_REFUSED a tone proof needs a tone playing in the live room; only with the owner's go-ahead in the conversation, then set LIVE_TONE_OK=1"); process.exit(2); }

function sum(items, field) {
  return items.reduce(function(total, item) { return total + Number(item?.[field] ?? 0); }, 0);
}

export function discordSourceOf(before, after) {
  const grew = after.voiceDiscordToZellousAudible - before.voiceDiscordToZellousAudible > 0;
  const human = (after.voiceSessions ?? []).some(function(session) { return session.discordHumanCount > 0; });
  if (grew && human) return "real-human";
  const tone = after.voiceAudio?.testTone;
  if (tone?.enabled === true && tone.frames > (before.voiceAudio?.testTone?.frames ?? 0) && (after.voiceAudio?.discordToZellous?.syntheticFramesOut ?? 0) > (before.voiceAudio?.discordToZellous?.syntheticFramesOut ?? 0)) return "synthetic-injector";
  return null;
}

export function assertVoiceProof(before, after, tone) {
  assert.equal(after.status, "ok", "health is not ok");
  assert.equal((after.degradedFeatures ?? []).length, 0, "degraded feature remains");
  assert.equal(after.voiceReflectionComplete, true, "voice reflection not complete");
  assert.equal(after.voiceReadinessReason, "VOICE_AUDIO_PROVEN", "readiness reason is " + String(after.voiceReadinessReason));
  assert.ok(after.voiceTokenCount >= 1 && after.voicePoolState === "ready", "no ready voice identity");
  assert.equal(after.privilegedIntentsEnabled, true, "privileged intents not live");
  assert.ok((after.voiceSessions ?? []).some(function(session) { return session.zellousHumanCount > 0; }), "no Zellous human bound to the bot");
  assert.equal(after.zellousVoiceBridge?.connected, true, "the Zellous voice bridge is not connected");
  const source = discordSourceOf(before, after);
  assert.ok(source, "no Discord-side source: no speaking Discord human and the test tone injector is off or sent nothing");
  if (source === "real-human") assert.equal(after.voiceEvidence?.source, "live", "the verdict rests on persisted evidence, not live audio");
  if (source === "synthetic-injector") {
    assert.ok(tone > 0, "the Zellous tone is required when the injector is the Discord-side source");
    assert.ok((after.voiceAudio?.discordToZellous?.output?.probeRatio ?? 0) >= 0.2, "the injected tone is not in the Discord to Zellous output");
  }
  assert.ok(after.voiceZellousToDiscordAudible - before.voiceZellousToDiscordAudible > 0, "no decoded Zellous to Discord audio energy during the window");
  const played = Object.values(after.voiceAudio?.discordPlayed ?? {});
  const playedBefore = Object.values(before.voiceAudio?.discordPlayed ?? {});
  assert.ok(sum(played, "audible") - sum(playedBefore, "audible") > 0, "the Discord player consumed no audible audio during the window");
  if (tone > 0) assert.ok(played.some(function(item) { return typeof item.probeRatio === "number" && item.probeRatio >= 0.2; }), "the Discord-bound audio does not carry the " + String(tone) + " Hz tone");
  assert.equal(findSecretPattern(JSON.stringify(after)), null, "secret value in health");
  return { source, realHumanProven: source === "real-human" };
}

async function waitSelfTest() {
  const speaking = [0, 0, 0, 5, 12].map(function(audible, index) { return { voiceSessions: [{ discordHumanCount: index >= 2 ? 1 : 0 }], voiceDiscordToZellousAudible: audible }; });
  let index = 0;
  const found = await waitForSpeakingHuman(async function() { return speaking[Math.min(index++, speaking.length - 1)]; }, async function() {}, 5000, 1);
  assert.ok(found && found.voiceDiscordToZellousAudible === 5, "a speaking Discord human was not detected");
  index = 0;
  const silent = await waitForSpeakingHuman(async function() { index += 1; return { voiceSessions: [{ discordHumanCount: 1 }], voiceDiscordToZellousAudible: 4 }; }, async function() {}, 30, 5);
  assert.equal(silent, null, "a silent Discord human was reported as speaking");
  const absent = await waitForSpeakingHuman(async function() { return { voiceSessions: [{ discordHumanCount: 0 }], voiceDiscordToZellousAudible: Date.now() }; }, async function() {}, 30, 5);
  assert.equal(absent, null, "audio with no Discord human was reported as a speaking human");
}

function selfTest() {
  const session = { discordHumanCount: 1, zellousHumanCount: 1 };
  const player = { bot: { audible: 90, probeRatio: 0.9 } };
  const human = { status: "ok", degradedFeatures: [], voiceReflectionComplete: true, voiceReadinessReason: "VOICE_AUDIO_PROVEN", voiceEvidence: { source: "live" }, voiceTokenCount: 2, voicePoolState: "ready", privilegedIntentsEnabled: true, voiceSessions: [session], zellousVoiceBridge: { connected: true }, voiceDiscordToZellousAudible: 40, voiceZellousToDiscordAudible: 90, voiceAudio: { discordPlayed: player, testTone: { enabled: false, frames: 0 }, discordToZellous: { syntheticFramesOut: 0, output: { probeRatio: null } } } };
  const injector = { ...human, voiceDiscordToZellousAudible: 0, voiceEvidence: { source: "persisted" }, voiceSessions: [{ discordHumanCount: 0, zellousHumanCount: 1 }], voiceAudio: { discordPlayed: player, testTone: { enabled: true, frames: 300 }, discordToZellous: { syntheticFramesOut: 300, output: { probeRatio: 0.99 } } } };
  const start = { voiceDiscordToZellousAudible: 0, voiceZellousToDiscordAudible: 0, voiceAudio: { discordPlayed: { bot: { audible: 0 } }, testTone: { frames: 0 }, discordToZellous: { syntheticFramesOut: 0 } } };
  assert.deepEqual(assertVoiceProof(start, human, 659), { source: "real-human", realHumanProven: true });
  assert.deepEqual(assertVoiceProof(start, injector, 659), { source: "synthetic-injector", realHumanProven: false });
  const cases = [
    [start, { ...human, status: "degraded" }, 659, "a degraded status did not fail"],
    [start, { ...human, degradedFeatures: ["x"] }, 659, "a degraded feature did not fail"],
    [start, { ...human, voiceReflectionComplete: false }, 659, "an incomplete verdict did not fail"],
    [start, { ...human, voiceReadinessReason: "VOICE_AUDIO_SILENT" }, 659, "a silent reason did not fail"],
    [start, { ...human, voiceEvidence: { source: "persisted" } }, 659, "persisted evidence for a real human did not fail"],
    [start, { ...human, voiceSessions: [{ discordHumanCount: 1, zellousHumanCount: 0 }] }, 659, "no Zellous human did not fail"],
    [{ ...start, voiceZellousToDiscordAudible: 90 }, human, 659, "silent Zellous to Discord did not fail"],
    [{ ...start, voiceAudio: { ...start.voiceAudio, discordPlayed: { bot: { audible: 90 } } } }, human, 659, "a silent Discord player did not fail"],
    [start, { ...human, voiceAudio: { ...human.voiceAudio, discordPlayed: { bot: { audible: 90, probeRatio: 0.01 } } } }, 659, "a missing Zellous tone did not fail"],
    [start, { ...injector, voiceDiscordToZellousAudible: 0, voiceAudio: { ...injector.voiceAudio, testTone: { enabled: false, frames: 0 }, discordToZellous: { syntheticFramesOut: 0, output: { probeRatio: null } } } }, 659, "no Discord source at all did not fail"],
    [start, injector, 0, "the injector without the Zellous tone did not fail"],
    [start, { ...injector, voiceAudio: { ...injector.voiceAudio, discordToZellous: { syntheticFramesOut: 300, output: { probeRatio: 0.01 } } } }, 659, "an injected tone absent from the output did not fail"],
    [start, { ...injector, voiceAudio: { ...injector.voiceAudio, testTone: { enabled: true, frames: 0 } } }, 659, "an injector that sent nothing did not fail"]
  ];
  for (const [a, b, tone, label] of cases) {
    let threw = false;
    try { assertVoiceProof(a, b, tone); } catch { threw = true; }
    assert.ok(threw, label);
  }
  console.log("VOICE_PROOF_SELF_TEST_PASS cases=" + String(cases.length + 2));
}

export async function waitForSpeakingHuman(readHealth, pause, waitMs, pollMs) {
  const deadline = Date.now() + waitMs;
  let previous = null;
  while (Date.now() < deadline) {
    const current = await readHealth();
    const human = (current.voiceSessions ?? []).some(function(session) { return session.discordHumanCount > 0; });
    if (previous && human && current.voiceDiscordToZellousAudible - previous.voiceDiscordToZellousAudible >= 3) return current;
    previous = current;
    await pause(pollMs);
  }
  return null;
}

async function health() {
  return await (await fetch(base + "/health", { signal: AbortSignal.timeout(10000) })).json();
}

async function live() {
  const waitMs = Number(process.env.VOICE_PROOF_WAIT_MS ?? 0);
  if (waitMs > 0) {
    const heard = await waitForSpeakingHuman(health, function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); }, waitMs, 2000);
    assert.ok(heard, "no speaking Discord human appeared within " + String(waitMs) + " ms");
    console.log("VOICE_PROOF_HUMAN_HEARD discordToZellousAudible=" + String(heard.voiceDiscordToZellousAudible));
  }
  const before = await health();
  await new Promise(function(resolve) { setTimeout(resolve, windowMs); });
  const after = await health();
  const verdict = assertVoiceProof(before, after, toneHz);
  const played = Object.values(after.voiceAudio.discordPlayed);
  const probeRatio = Math.max(...played.map(function(item) { return typeof item.probeRatio === "number" ? item.probeRatio : 0; }));
  const marker = randomUUID();
  const response = await fetch(base + "/voice-proof", { method: "POST", headers: { "content-type": "application/json", ...(process.env.HEALTH_AUTH_TOKEN ? { authorization: "Bearer " + process.env.HEALTH_AUTH_TOKEN } : {}) }, body: JSON.stringify({ marker, windowMs, toneHz, probeRatio, discordSource: verdict.source }), signal: AbortSignal.timeout(10000) });
  const answer = await response.json();
  assert.equal(response.status, 200, "live service refused the voice proof: " + JSON.stringify(answer));
  const confirmed = await health();
  assert.equal(confirmed.voiceProof?.marker, marker, "health does not report the accepted proof");
  const result = { ok: true, discordSource: verdict.source, realHuman: answer.realHuman, syntheticFrames: after.voiceAudio.testTone.frames - (before.voiceAudio.testTone?.frames ?? 0), syntheticProbeRatio: after.voiceAudio.discordToZellous.output.probeRatio, marker, acceptedAt: answer.acceptedAt, windowMs, toneHz, probeRatio, discordToZellousAudibleGrowth: after.voiceDiscordToZellousAudible - before.voiceDiscordToZellousAudible, zellousToDiscordAudibleGrowth: after.voiceZellousToDiscordAudible - before.voiceZellousToDiscordAudible, playedAudible: played.reduce(function(total, item) { return total + item.audible; }, 0), hubIsBridge: after.zellousVoiceBridge.hubIsBridge, evidenceSource: after.voiceEvidence.source, healthOk: confirmed.status === "ok", voiceReflectionComplete: confirmed.voiceReflectionComplete, degradedFeatureCount: confirmed.degradedFeatures.length, secretFound: false };
  const output = JSON.stringify(result);
  assert.equal(findSecretPattern(output), null, "secret value in output");
  const dir = join(scratchRoot(), "zellous-discord");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "voice-proof-result.json"), output, { mode: 0o600 });
  console.log("VOICE_PROOF_PASS marker=" + marker + " d2zAudible=" + String(result.discordToZellousAudibleGrowth) + " z2dAudible=" + String(result.zellousToDiscordAudibleGrowth) + " playedAudible=" + String(result.playedAudible) + " probeRatio=" + String(probeRatio) + " hubIsBridge=" + String(result.hubIsBridge) + " discordSource=" + verdict.source + " realHumanProven=" + String(result.realHuman.proven));
}

if (process.argv.includes("--self-test")) { selfTest(); await waitSelfTest(); console.log("VOICE_PROOF_WAIT_SELF_TEST_PASS cases=3"); }
else await live();
