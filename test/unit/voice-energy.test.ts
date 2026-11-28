import test from "node:test";
import assert from "node:assert/strict";
import { EnergyMeter } from "../../src/voice/energy.js";

function tone(frequency: number, frames: number): Buffer[] {
  const out: Buffer[] = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const pcm = Buffer.alloc(960 * 4);
    for (let index = 0; index < 960; index += 1) {
      const value = Math.round(8000 * Math.sin((2 * Math.PI * frequency * (frame * 960 + index)) / 48000));
      pcm.writeInt16LE(value, index * 4);
      pcm.writeInt16LE(value, index * 4 + 2);
    }
    out.push(pcm);
  }
  return out;
}

test("energy meter identifies a 440 Hz tone and counts it audible", () => {
  const meter = new EnergyMeter();
  for (const frame of tone(440, 30)) meter.observe(frame);
  const snapshot = meter.snapshot();
  assert.equal(snapshot.audible, 30);
  assert.ok(snapshot.dominantHz !== null && Math.abs(snapshot.dominantHz - 440) <= 10, String(snapshot.dominantHz));
  assert.ok(snapshot.peakRms > 5000);
});

test("energy meter reports silence as inaudible with no frequency", () => {
  const meter = new EnergyMeter();
  for (let index = 0; index < 30; index += 1) meter.observe(Buffer.alloc(960 * 4));
  const snapshot = meter.snapshot();
  assert.equal(snapshot.audible, 0);
  assert.equal(snapshot.dominantHz, null);
  assert.equal(snapshot.lastAudibleAgoMs, null);
});
