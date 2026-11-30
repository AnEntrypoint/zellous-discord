import test from "node:test";
import assert from "node:assert/strict";
import { SoftLimiter } from "../../src/voice/limiter.js";

function run(limiter: SoftLimiter, values: number[]): number[] {
  const mixed = Int32Array.from(values);
  const out = Buffer.alloc(values.length * 2);
  limiter.process(mixed, out, 2);
  return values.map((_, index) => out.readInt16LE(index * 2));
}

test("limiter leaves a quiet mix bit-identical", () => {
  const limiter = new SoftLimiter();
  const input = Array.from({ length: 1920 }, (_, index) => Math.round(12000 * Math.sin(index / 7)));
  assert.deepEqual(run(limiter, input), input);
  assert.equal(limiter.stats().limitedFrames, 0);
  assert.equal(limiter.stats().minGain, 1);
});

test("limiter keeps a summed mix far over full scale below full scale and counts the overs", () => {
  const limiter = new SoftLimiter();
  const input = Array.from({ length: 1920 }, (_, index) => Math.round(60000 * Math.sin(index / 9)));
  const out = run(limiter, input);
  assert.ok(out.every((value) => Math.abs(value) < 32767));
  assert.ok(limiter.stats().overSamples > 0);
  assert.ok(limiter.stats().peakIn > 32767);
  assert.ok(limiter.stats().peakOut < 31000);
  assert.ok(limiter.stats().minGain < 0.6);
});

test("limiter releases back to unity after the loud frame", () => {
  const limiter = new SoftLimiter();
  run(limiter, Array.from({ length: 1920 }, () => 50000));
  const quiet = Array.from({ length: 1920 }, () => 3000);
  let last: number[] = [];
  for (let frame = 0; frame < 120; frame += 1) last = run(limiter, quiet);
  assert.equal(last[last.length - 1], 3000);
});

test("limiter handles negative extremes", () => {
  const limiter = new SoftLimiter();
  const out = run(limiter, Array.from({ length: 1920 }, () => -200000));
  assert.ok(out.every((value) => value < 0 && value > -32768));
});
