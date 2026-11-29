import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "./lib/env.mjs";

function assertProof(result) {
  assert.equal(result.ok, true, "missing voice proof");
  assert.ok(["real-human", "synthetic-injector"].includes(result.discordSource), "no Discord-side source recorded");
  assert.equal(typeof result.realHuman?.proven, "boolean", "the real-human field is missing");
  if (result.discordSource === "real-human") {
    assert.ok(result.discordToZellousAudibleGrowth > 0, "Discord-origin decoded audio missing");
    assert.equal(result.evidenceSource, "live", "proof rests on persisted evidence");
    assert.equal(result.realHuman.proven, true, "a real-human proof must say so");
  } else {
    assert.ok(result.syntheticFrames > 0, "the injector sent nothing");
    assert.ok(result.syntheticProbeRatio >= 0.2, "the injected tone is not in the output");
    assert.ok(result.toneHz > 0, "the Zellous tone is required with the injector");
    assert.equal(result.realHuman.proven, result.discordToZellousAudibleGrowth > 0, "the real-human field disagrees with the measured Discord-origin audio");
  }
  assert.ok(result.zellousToDiscordAudibleGrowth > 0, "Zellous-origin decoded audio missing");
  assert.ok(result.playedAudible > 0, "the Discord player consumed no audible audio");
  assert.equal(result.secretFound ?? false, false, "secret value in output");
  assert.equal(result.healthOk, true, "health is not ok");
  assert.equal(result.voiceReflectionComplete, true, "voice reflection not complete");
  assert.equal(result.degradedFeatureCount, 0, "degraded feature remains");
  if (result.toneHz > 0) assert.ok(result.probeRatio >= 0.2, "the tone is not in the Discord-bound audio");
}

function selfTest() {
  const base = { ok: true, discordSource: "real-human", realHuman: { proven: true }, discordToZellousAudibleGrowth: 5, zellousToDiscordAudibleGrowth: 9, playedAudible: 9, evidenceSource: "live", healthOk: true, voiceReflectionComplete: true, degradedFeatureCount: 0, toneHz: 659, probeRatio: 0.9 };
  const synthetic = { ...base, discordSource: "synthetic-injector", realHuman: { proven: false }, discordToZellousAudibleGrowth: 0, evidenceSource: "persisted", syntheticFrames: 300, syntheticProbeRatio: 0.99 };
  const cases = [
    [{ ...base, discordToZellousAudibleGrowth: 0 }, "Discord-origin decoded audio missing"],
    [{ ...base, zellousToDiscordAudibleGrowth: 0 }, "Zellous-origin decoded audio missing"],
    [{ ...base, playedAudible: 0 }, "a silent Discord player"],
    [{ ...base, evidenceSource: "persisted" }, "persisted evidence"],
    [{ ...base, secretFound: true }, "secret value in output"],
    [{ ...base, healthOk: false }, "health is not ok"],
    [{ ...base, voiceReflectionComplete: false }, "voice reflection not complete"],
    [{ ...base, degradedFeatureCount: 1 }, "degraded feature remains"],
    [{ ...base, probeRatio: 0.01 }, "a missing tone"],
    [{ ...base, discordSource: "none" }, "no Discord-side source"],
    [{ ...base, realHuman: undefined }, "a missing real-human field"],
    [{ ...base, evidenceSource: "persisted" }, "a real-human proof on persisted evidence"],
    [{ ...synthetic, syntheticFrames: 0 }, "an injector that sent nothing"],
    [{ ...synthetic, syntheticProbeRatio: 0.01 }, "an injected tone missing from the output"],
    [{ ...synthetic, toneHz: 0 }, "the injector without the Zellous tone"],
    [{ ...synthetic, realHuman: { proven: true } }, "a synthetic proof claiming a real human"],
    [{ ...base, realHuman: { proven: false } }, "a real-human proof denying itself"]
  ];
  assertProof(base);
  assertProof(synthetic);
  for (const [value, label] of cases) {
    let threw = false;
    try { assertProof(value); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  console.log("VOICE_PROOF_RED_CHECK_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const scratch = scratchRoot();
  const result = JSON.parse(readFileSync(join(scratch, "zellous-discord", "voice-proof-result.json"), "utf8"));
  assertProof(result);
  const stored = JSON.parse(readFileSync(join(process.cwd(), "data", "voice-proof.json"), "utf8"));
  assert.equal(stored.marker, result.marker, "persisted proof marker differs");
  assert.equal(statSync(join(process.cwd(), "data", "voice-proof.json")).mode & 0o777, 0o600, "voice-proof.json is not mode 600");
  console.log("VOICE_PROOF_RED_CHECK_PASS marker=" + result.marker);
}
