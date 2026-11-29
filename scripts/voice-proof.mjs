import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findSecretPattern } from "../dist/redaction.js";

const base = process.env.ZDBRIDGE_HEALTH_URL ?? "http://127.0.0.1:8789";
const windowMs = Number(process.env.VOICE_PROOF_MS ?? 30000);
const toneHz = Number(process.env.VOICE_PROOF_TONE_HZ ?? 0);

function sum(items, field) {
  return items.reduce(function(total, item) { return total + Number(item?.[field] ?? 0); }, 0);
}

export function assertVoiceProof(before, after, tone) {
  assert.equal(after.status, "ok", "health is not ok");
  assert.equal((after.degradedFeatures ?? []).length, 0, "degraded feature remains");
  assert.equal(after.voiceReflectionComplete, true, "voice reflection not complete");
  assert.equal(after.voiceReadinessReason, "VOICE_AUDIO_PROVEN", "readiness reason is " + String(after.voiceReadinessReason));
  assert.equal(after.voiceEvidence?.source, "live", "the verdict rests on persisted evidence, not live audio");
  assert.ok(after.voiceTokenCount >= 1 && after.voicePoolState === "ready", "no ready voice identity");
  assert.equal(after.privilegedIntentsEnabled, true, "privileged intents not live");
  assert.ok((after.voiceSessions ?? []).some(function(session) { return session.discordHumanCount > 0; }), "no Discord human in the bridged channel");
  assert.ok((after.voiceSessions ?? []).some(function(session) { return session.zellousHumanCount > 0; }), "no Zellous human bound to the bot");
  assert.equal(after.zellousVoiceBridge?.connected, true, "the Zellous voice bridge is not connected");
  assert.ok(after.voiceDiscordToZellousAudible - before.voiceDiscordToZellousAudible > 0, "no decoded Discord to Zellous audio energy during the window");
  assert.ok(after.voiceZellousToDiscordAudible - before.voiceZellousToDiscordAudible > 0, "no decoded Zellous to Discord audio energy during the window");
  const played = Object.values(after.voiceAudio?.discordPlayed ?? {});
  const playedBefore = Object.values(before.voiceAudio?.discordPlayed ?? {});
  assert.ok(sum(played, "audible") - sum(playedBefore, "audible") > 0, "the Discord player consumed no audible audio during the window");
  if (tone > 0) assert.ok(played.some(function(item) { return typeof item.probeRatio === "number" && item.probeRatio >= 0.2; }), "the Discord-bound audio does not carry the " + String(tone) + " Hz tone");
  assert.equal(findSecretPattern(JSON.stringify(after)), null, "secret value in health");
}

function selfTest() {
  const session = { discordHumanCount: 1, zellousHumanCount: 1 };
  const good = { status: "ok", degradedFeatures: [], voiceReflectionComplete: true, voiceReadinessReason: "VOICE_AUDIO_PROVEN", voiceEvidence: { source: "live" }, voiceTokenCount: 2, voicePoolState: "ready", privilegedIntentsEnabled: true, voiceSessions: [session], zellousVoiceBridge: { connected: true }, voiceDiscordToZellousAudible: 40, voiceZellousToDiscordAudible: 90, voiceAudio: { discordPlayed: { bot: { audible: 90, probeRatio: 0.9 } } } };
  const start = { voiceDiscordToZellousAudible: 0, voiceZellousToDiscordAudible: 0, voiceAudio: { discordPlayed: { bot: { audible: 0 } } } };
  assertVoiceProof(start, good, 659);
  const cases = [
    [start, { ...good, status: "degraded" }, "a degraded status did not fail"],
    [start, { ...good, degradedFeatures: ["x"] }, "a degraded feature did not fail"],
    [start, { ...good, voiceReflectionComplete: false }, "an incomplete verdict did not fail"],
    [start, { ...good, voiceReadinessReason: "VOICE_AUDIO_SILENT" }, "a silent reason did not fail"],
    [start, { ...good, voiceEvidence: { source: "persisted" } }, "persisted evidence did not fail"],
    [start, { ...good, voiceSessions: [{ discordHumanCount: 0, zellousHumanCount: 1 }] }, "no Discord human did not fail"],
    [start, { ...good, voiceSessions: [{ discordHumanCount: 1, zellousHumanCount: 0 }] }, "no Zellous human did not fail"],
    [{ ...start, voiceDiscordToZellousAudible: 40 }, good, "silent Discord to Zellous did not fail"],
    [{ ...start, voiceZellousToDiscordAudible: 90 }, good, "silent Zellous to Discord did not fail"],
    [{ ...start, voiceAudio: { discordPlayed: { bot: { audible: 90 } } } }, good, "a silent Discord player did not fail"],
    [start, { ...good, voiceAudio: { discordPlayed: { bot: { audible: 90, probeRatio: 0.01 } } } }, "a missing tone did not fail"]
  ];
  for (const [a, b, label] of cases) {
    let threw = false;
    try { assertVoiceProof(a, b, 659); } catch { threw = true; }
    assert.ok(threw, label);
  }
  console.log("VOICE_PROOF_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

async function health() {
  return await (await fetch(base + "/health", { signal: AbortSignal.timeout(10000) })).json();
}

async function live() {
  const before = await health();
  await new Promise(function(resolve) { setTimeout(resolve, windowMs); });
  const after = await health();
  assertVoiceProof(before, after, toneHz);
  const played = Object.values(after.voiceAudio.discordPlayed);
  const probeRatio = Math.max(...played.map(function(item) { return typeof item.probeRatio === "number" ? item.probeRatio : 0; }));
  const marker = randomUUID();
  const response = await fetch(base + "/voice-proof", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ marker, windowMs, toneHz, probeRatio }), signal: AbortSignal.timeout(10000) });
  const answer = await response.json();
  assert.equal(response.status, 200, "live service refused the voice proof: " + JSON.stringify(answer));
  const confirmed = await health();
  assert.equal(confirmed.voiceProof?.marker, marker, "health does not report the accepted proof");
  const result = { ok: true, marker, acceptedAt: answer.acceptedAt, windowMs, toneHz, probeRatio, discordToZellousAudibleGrowth: after.voiceDiscordToZellousAudible - before.voiceDiscordToZellousAudible, zellousToDiscordAudibleGrowth: after.voiceZellousToDiscordAudible - before.voiceZellousToDiscordAudible, playedAudible: played.reduce(function(total, item) { return total + item.audible; }, 0), hubIsBridge: after.zellousVoiceBridge.hubIsBridge, evidenceSource: after.voiceEvidence.source, healthOk: confirmed.status === "ok", voiceReflectionComplete: confirmed.voiceReflectionComplete, degradedFeatureCount: confirmed.degradedFeatures.length, secretFound: false };
  const output = JSON.stringify(result);
  assert.equal(findSecretPattern(output), null, "secret value in output");
  const dir = join(process.env.HYPERAGENT_SCRATCH || "/config/workspace/tmp", "zellous-discord");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "voice-proof-result.json"), output, { mode: 0o600 });
  console.log("VOICE_PROOF_PASS marker=" + marker + " d2zAudible=" + String(result.discordToZellousAudibleGrowth) + " z2dAudible=" + String(result.zellousToDiscordAudibleGrowth) + " playedAudible=" + String(result.playedAudible) + " probeRatio=" + String(probeRatio) + " hubIsBridge=" + String(result.hubIsBridge));
}

if (process.argv.includes("--self-test")) selfTest();
else await live();
