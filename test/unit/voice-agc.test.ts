import test from "node:test";
import assert from "node:assert/strict";
import OpusScript from "opusscript";
import { OpusMixer } from "../../src/voice/mixer.js";
import { pcmRms } from "../../src/voice/energy.js";

function tone(amp: number, hz = 440, phase = { t: 0 }): Buffer {
  const pcm = Buffer.alloc(960 * 4);
  for (let sample = 0; sample < 960; sample += 1) {
    const value = Math.round(amp * Math.sin(phase.t));
    phase.t += (2 * Math.PI * hz) / 48000;
    pcm.writeInt16LE(value, sample * 4);
    pcm.writeInt16LE(value, sample * 4 + 2);
  }
  return pcm;
}

async function run(amp: number, agc: boolean): Promise<{ rms: number; peak: number; gain: number }> {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const levels: number[] = [];
  let peak = 0;
  const mixer = new OpusMixer((opus) => { const pcm = Buffer.from(decoder.decode(opus)); levels.push(pcmRms(pcm)); for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i))); }, 5, 0, 15000, agc ? { targetRms: 4500, gateRms: 400, maxGain: 3 } : null);
  mixer.start();
  const phase = { t: 0 };
  for (let frame = 0; frame < 250; frame += 1) {
    mixer.push("s", Buffer.from(encoder.encode(tone(amp, 440, phase), 960)));
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
  const gain = mixer.counters().perSource.s?.agcGain ?? 1;
  mixer.stop();
  encoder.delete();
  decoder.delete();
  const tail = levels.slice(-40);
  return { rms: tail.reduce((sum, value) => sum + value, 0) / Math.max(1, tail.length), peak, gain };
}

test("a quiet speaker is raised toward the target and the output stays under full scale", async () => {
  const off = await run(2800, false);
  const on = await run(2800, true);
  assert.ok(on.rms > off.rms * 1.8, "level " + String(on.rms) + " against " + String(off.rms));
  assert.ok(on.rms < 4500 * 1.15);
  assert.ok(on.gain > 1.5 && on.gain <= 3);
  assert.ok(on.peak < 31000);
});

test("a loud speaker is not cut and silence or noise below the gate is not boosted", async () => {
  const loud = await run(9000, true);
  assert.ok(loud.gain <= 1.05);
  const noise = await run(150, true);
  assert.ok(noise.gain <= 1.01);
});
