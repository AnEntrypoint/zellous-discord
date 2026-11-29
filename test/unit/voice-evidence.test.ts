import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EVIDENCE_MAX_AGE_MS, evidencePath, loadEvidence, saveEvidence } from "../../src/voice/evidence.js";
import { emptyVoiceProof, mergeVoiceProof, voiceReadiness } from "../../src/voice/readiness.js";
import { loadConfig } from "../../src/config.js";

const complete = { identityCount: 1, frameCount: 40, discordToZellousFrames: 20, zellousToDiscordFrames: 20, discordToZellousAudible: 9, zellousToDiscordAudible: 11, mixedAudio: true };

test("evidence is saved at mode 600 and reloaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  saveEvidence(dir, { proof: complete, evidenceAt: Date.now() });
  assert.equal(statSync(evidencePath(dir)).mode & 0o777, 0o600);
  assert.deepEqual(loadEvidence(dir)?.proof, { ...complete, identityCount: 0 });
});

test("evidence older than the maximum age, from the future or corrupt is ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  const now = Date.now();
  saveEvidence(dir, { proof: complete, evidenceAt: now - EVIDENCE_MAX_AGE_MS - 1000 });
  assert.equal(loadEvidence(dir, now), null);
  saveEvidence(dir, { proof: complete, evidenceAt: now + 3600000 });
  assert.equal(loadEvidence(dir, now), null);
  writeFileSync(evidencePath(dir), "{not json");
  assert.equal(loadEvidence(dir, now), null);
  writeFileSync(evidencePath(dir), JSON.stringify({ proof: { ...complete, frameCount: -4 }, evidenceAt: now }));
  assert.equal(loadEvidence(dir, now), null);
});

test("a restart with recent persisted evidence stays complete and a fresh install does not", () => {
  const config = loadConfig({ DISCORD_TOKEN: "token-x", DISCORD_VOICE_TOKENS: "token-a", DISCORD_PRIVILEGED_INTENTS: "true", DISCORD_GUILD_ID: "367741339393327104" });
  const live = emptyVoiceProof();
  assert.equal(voiceReadiness(config, live).complete, false);
  assert.equal(voiceReadiness(config, mergeVoiceProof(live, complete)).complete, true);
  assert.equal(voiceReadiness(config, mergeVoiceProof(live, { ...complete, zellousToDiscordAudible: 0 })).complete, false);
  assert.equal(mergeVoiceProof(live, null), live);
});

test("carried evidence never supplies identities or mixing and expires after thirty minutes", () => {
  const live = { ...emptyVoiceProof(), identityCount: 0 };
  const merged = mergeVoiceProof(live, { ...complete, identityCount: 5, mixedAudio: true });
  assert.equal(merged.identityCount, 0);
  assert.equal(merged.mixedAudio, false);
  assert.equal(EVIDENCE_MAX_AGE_MS, 30 * 60 * 1000);
  const dir = mkdtempSync(join(tmpdir(), "evidence-"));
  const now = Date.now();
  saveEvidence(dir, { proof: complete, evidenceAt: now - 29 * 60 * 1000 });
  assert.notEqual(loadEvidence(dir, now), null);
  saveEvidence(dir, { proof: complete, evidenceAt: now - 31 * 60 * 1000 });
  assert.equal(loadEvidence(dir, now), null);
});
