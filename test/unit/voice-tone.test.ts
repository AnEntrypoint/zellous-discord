import test from "node:test";
import assert from "node:assert/strict";
import { OpusMixer } from "../../src/voice/mixer.js";
import { ToneInjector, TONE_SOURCE_ID } from "../../src/voice/tone.js";

test("injected tone reaches the output at its frequency but never counts as real audible audio", async () => {
  const emitted: Array<{ active: number; real: number }> = [];
  const mixer = new OpusMixer((_opus, active, real) => emitted.push({ active, real }), 5, 600);
  const tone = new ToneInjector(mixer, 600, 200, 5000);
  (tone as unknown as { burst(): void }).burst();
  mixer.start();
  await new Promise((resolve) => setTimeout(resolve, 600));
  const counters = mixer.counters();
  const state = tone.state();
  mixer.stop();
  tone.stop();
  assert.ok(state.frames >= 8);
  assert.ok(emitted.length >= 8);
  assert.ok(emitted.every((item) => item.real === 0));
  assert.equal(counters.audibleFramesOut, 0);
  assert.equal(counters.audiblePacketsIn, 0);
  assert.ok(counters.syntheticFramesOut >= 8);
  assert.ok(counters.output.dominantHz !== null && Math.abs(counters.output.dominantHz - 600) <= 30, String(counters.output.dominantHz));
  assert.ok(counters.output.probeRatio !== null && counters.output.probeRatio > 0.5 && counters.output.probeRatio <= 1.05, String(counters.output.probeRatio));
  assert.equal(counters.perSource[TONE_SOURCE_ID.slice(0, 8)]?.synthetic, true);
});

test("tone injector is off when no frequency is set and bounds burst and interval", () => {
  const mixer = new OpusMixer(() => undefined, 5);
  const off = new ToneInjector(mixer, 0, 2000, 10000);
  off.start();
  assert.equal(off.state().enabled, false);
  const clamped = new ToneInjector(mixer, 440, 60000, 10).state();
  assert.equal(clamped.burstMs, 5000);
  assert.equal(clamped.intervalMs, 5000);
  off.stop();
  mixer.stop();
});
