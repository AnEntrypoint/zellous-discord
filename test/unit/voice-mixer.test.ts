import test from "node:test";
import assert from "node:assert/strict";
import OpusScript from "opusscript";
import { OpusMixer } from "../../src/voice/mixer.js";

function tone(frequency: number): Buffer {
  const pcm = Buffer.alloc(960 * 2 * 2);
  for (let index = 0; index < 960; index += 1) {
    const value = Math.round(8000 * Math.sin((2 * Math.PI * frequency * index) / 48000));
    pcm.writeInt16LE(value, index * 4);
    pcm.writeInt16LE(value, index * 4 + 2);
  }
  return pcm;
}

test("mixer decodes two sources and emits one encoded frame per tick", async () => {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const emitted: Array<{ size: number; active: number }> = [];
  const mixer = new OpusMixer((opus, active) => emitted.push({ size: opus.length, active }), 5);
  for (let frame = 0; frame < 6; frame += 1) {
    mixer.push("a", Buffer.from(encoder.encode(tone(440), 960)));
    mixer.push("b", Buffer.from(encoder.encode(tone(660), 960)));
  }
  mixer.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  mixer.stop();
  encoder.delete();
  assert.ok(emitted.length >= 4);
  assert.ok(emitted.every((item) => item.size > 0));
  assert.ok(emitted.some((item) => item.active === 2));
});

test("mixer emits nothing with no queued audio", async () => {
  const emitted: number[] = [];
  const mixer = new OpusMixer((opus) => emitted.push(opus.length), 5);
  mixer.start();
  await new Promise((resolve) => setTimeout(resolve, 40));
  mixer.stop();
  assert.equal(emitted.length, 0);
});

test("mixer counts decoded audio energy and ignores silence", async () => {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const mixer = new OpusMixer(() => undefined, 5);
  const quietEncoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  for (let frame = 0; frame < 6; frame += 1) {
    mixer.push("loud", Buffer.from(encoder.encode(tone(440), 960)));
    mixer.push("quiet", Buffer.from(quietEncoder.encode(Buffer.alloc(960 * 4), 960)));
  }
  mixer.start();
  await new Promise((resolve) => setTimeout(resolve, 100));
  quietEncoder.delete();
  const counters = mixer.counters();
  mixer.stop();
  encoder.delete();
  assert.equal(counters.audiblePacketsIn, 6);
  assert.ok(counters.audibleFramesOut >= 4);
  assert.ok(counters.peakRmsOut > 1000);
});

test("mixer reports no audible output for silent input", async () => {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const mixer = new OpusMixer(() => undefined, 5);
  for (let frame = 0; frame < 6; frame += 1) mixer.push("quiet", Buffer.from(encoder.encode(Buffer.alloc(960 * 4), 960)));
  mixer.start();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const counters = mixer.counters();
  mixer.stop();
  encoder.delete();
  assert.ok(counters.framesOut >= 4);
  assert.equal(counters.audibleFramesOut, 0);
  assert.equal(counters.audiblePacketsIn, 0);
});

test("a source that stopped sending is swept from the mixer and its stats", async () => {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const mixer = new OpusMixer(() => undefined, 5, 0, 120);
  for (let frame = 0; frame < 6; frame += 1) {
    mixer.push("gone", Buffer.from(encoder.encode(tone(440), 960)));
    mixer.push("stays", Buffer.from(encoder.encode(tone(660), 960)));
  }
  mixer.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(mixer.counters().sources, 2);
  const feeder = setInterval(() => mixer.push("stays", Buffer.from(encoder.encode(tone(660), 960))), 20);
  await new Promise((resolve) => setTimeout(resolve, 400));
  clearInterval(feeder);
  const counters = mixer.counters();
  mixer.stop();
  encoder.delete();
  assert.equal(counters.sources, 1);
  assert.deepEqual(Object.keys(counters.perSource), ["stays"]);
  assert.equal(counters.sweptSources, 1);
});

test("recentRms reads zero once the last audible frame is a second old", async () => {
  const { EnergyMeter } = await import("../../src/voice/energy.js");
  const meter = new EnergyMeter(0);
  meter.observe(tone(440));
  assert.ok(meter.snapshot().recentRms > 1000);
  const realNow = Date.now;
  Date.now = () => realNow() + 1500;
  try { assert.equal(meter.snapshot().recentRms, 0); assert.ok((meter.snapshot().lastAudibleAgoMs ?? 0) >= 1500); } finally { Date.now = realNow; }
});
