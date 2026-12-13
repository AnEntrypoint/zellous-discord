import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

export const PRIVILEGED_OFF = ["message-content", "presence", "member-list"];
export const VOICE_UNPROVEN = "per-user-voice-reflection";
export const HOST_DEPENDENT = ["radio-decoder-missing"];

export function expectedDegraded({ privileged, voiceComplete }) {
  return [...(privileged ? [] : PRIVILEGED_OFF), ...(voiceComplete ? [] : [VOICE_UNPROVEN])];
}

export function judgeServe(health, expected) {
  const features = health.degradedFeatures ?? [];
  const unexpected = features.filter(function(feature) { return !expected.includes(feature) && !HOST_DEPENDENT.includes(feature); });
  const missing = expected.filter(function(feature) { return !features.includes(feature); });
  const policyRead = (health.policyReads?.lastGoodReadAgeSeconds ?? null) !== null;
  return { unexpected, missing, policyRead, settled: unexpected.length === 0 && missing.length === 0 && policyRead };
}

export function serveFailure(judged) {
  if (judged.unexpected.length) return "a short-lived instance shows a real degradation: " + judged.unexpected.join(",");
  if (judged.missing.length) return "hidden expected degradation: " + judged.missing.join(",");
  if (!judged.policyRead) return "the first policy read never succeeded";
  return null;
}

export async function settle(read, expected, { waitMs, stepMs, now = Date.now, pause = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); } }) {
  const deadline = now() + waitMs;
  for (;;) {
    const health = await read();
    const judged = judgeServe(health, expected);
    if (judged.settled || now() >= deadline) return { health, judged };
    await pause(stepMs);
  }
}

async function selfTest() {
  const expected = expectedDegraded({ privileged: false, voiceComplete: false });
  assert.deepEqual(expected, [...PRIVILEGED_OFF, VOICE_UNPROVEN]);
  assert.deepEqual(expectedDegraded({ privileged: true, voiceComplete: true }), []);
  const read = { lastGoodReadAgeSeconds: 0 };
  const fine = { degradedFeatures: expected, policyReads: read };
  assert.equal(serveFailure(judgeServe(fine, expected)), null);
  assert.match(serveFailure(judgeServe({ degradedFeatures: [...expected, "relays-below-quorum"], policyReads: read }, expected)), /real degradation: relays-below-quorum$/);
  assert.match(serveFailure(judgeServe({ degradedFeatures: [...expected, "policy-read-stale"], policyReads: { lastGoodReadAgeSeconds: null } }, expected)), /policy-read-stale/);
  assert.match(serveFailure(judgeServe({ degradedFeatures: expected.slice(1), policyReads: read }, expected)), /hidden expected degradation: message-content/);
  assert.match(serveFailure(judgeServe({ degradedFeatures: expected, policyReads: null }, expected)), /never succeeded/);
  let clock = 0;
  const timing = { waitMs: 100, stepMs: 10, now: function() { return clock; }, pause: async function(ms) { clock += ms; } };
  const early = { degradedFeatures: [...expected, "policy-read-stale"], policyReads: { lastGoodReadAgeSeconds: null } };
  const later = await settle(async function() { return clock < 30 ? early : fine; }, expected, timing);
  assert.deepEqual([later.judged.settled, clock], [true, 30]);
  clock = 0;
  const never = await settle(async function() { return early; }, expected, timing);
  assert.deepEqual([never.judged.settled, clock], [false, 100]);
  assert.equal(serveFailure(judgeServe({ degradedFeatures: [...expected, "radio-decoder-missing"], policyReads: read }, expected)), null);
  assert.match(serveFailure(judgeServe({ degradedFeatures: [...expected, "radio-decoder-missing", "side-chat-permissions"], policyReads: read }, expected)), /real degradation: side-chat-permissions$/);
  console.log("SERVE_EXPECT_SELF_TEST_PASS cases=11");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await selfTest();
