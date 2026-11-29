import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function assertProof(result) {
  assert.equal(result.ok, true, "missing voice proof");
  assert.ok(result.discordToZellousAudibleGrowth > 0, "Discord-origin decoded audio missing");
  assert.ok(result.zellousToDiscordAudibleGrowth > 0, "Zellous-origin decoded audio missing");
  assert.ok(result.playedAudible > 0, "the Discord player consumed no audible audio");
  assert.equal(result.evidenceSource, "live", "proof rests on persisted evidence");
  assert.equal(result.secretFound ?? false, false, "secret value in output");
  assert.equal(result.healthOk, true, "health is not ok");
  assert.equal(result.voiceReflectionComplete, true, "voice reflection not complete");
  assert.equal(result.degradedFeatureCount, 0, "degraded feature remains");
  if (result.toneHz > 0) assert.ok(result.probeRatio >= 0.2, "the tone is not in the Discord-bound audio");
}

function selfTest() {
  const base = { ok: true, discordToZellousAudibleGrowth: 5, zellousToDiscordAudibleGrowth: 9, playedAudible: 9, evidenceSource: "live", healthOk: true, voiceReflectionComplete: true, degradedFeatureCount: 0, toneHz: 659, probeRatio: 0.9 };
  const cases = [
    [{ ...base, discordToZellousAudibleGrowth: 0 }, "Discord-origin decoded audio missing"],
    [{ ...base, zellousToDiscordAudibleGrowth: 0 }, "Zellous-origin decoded audio missing"],
    [{ ...base, playedAudible: 0 }, "a silent Discord player"],
    [{ ...base, evidenceSource: "persisted" }, "persisted evidence"],
    [{ ...base, secretFound: true }, "secret value in output"],
    [{ ...base, healthOk: false }, "health is not ok"],
    [{ ...base, voiceReflectionComplete: false }, "voice reflection not complete"],
    [{ ...base, degradedFeatureCount: 1 }, "degraded feature remains"],
    [{ ...base, probeRatio: 0.01 }, "a missing tone"]
  ];
  assertProof(base);
  for (const [value, label] of cases) {
    let threw = false;
    try { assertProof(value); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  console.log("VOICE_PROOF_RED_CHECK_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const scratch = process.env.HYPERAGENT_SCRATCH || "/config/workspace/tmp";
  const result = JSON.parse(readFileSync(join(scratch, "zellous-discord", "voice-proof-result.json"), "utf8"));
  assertProof(result);
  const stored = JSON.parse(readFileSync(join(process.cwd(), "data", "voice-proof.json"), "utf8"));
  assert.equal(stored.marker, result.marker, "persisted proof marker differs");
  assert.equal(statSync(join(process.cwd(), "data", "voice-proof.json")).mode & 0o777, 0o600, "voice-proof.json is not mode 600");
  console.log("VOICE_PROOF_RED_CHECK_PASS marker=" + result.marker);
}
