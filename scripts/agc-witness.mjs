import assert from "node:assert/strict";
import OpusScript from "opusscript";
import { OpusMixer } from "../dist/voice/mixer.js";
import { pcmRms } from "../dist/voice/energy.js";

const RATE = 48000;
function burst(amp, hz, phase) {
  const pcm = Buffer.alloc(960 * 4);
  for (let sample = 0; sample < 960; sample += 1) {
    const value = Math.round(amp * Math.sin(phase.t));
    phase.t += (2 * Math.PI * hz) / RATE;
    pcm.writeInt16LE(value, sample * 4);
    pcm.writeInt16LE(value, sample * 4 + 2);
  }
  return pcm;
}

async function run(amp, agc) {
  const encoder = new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
  const decoder = new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
  const levels = [];
  let peak = 0;
  const mixer = new OpusMixer((opus) => {
    const pcm = Buffer.from(decoder.decode(opus));
    levels.push(pcmRms(pcm));
    for (let index = 0; index < pcm.length; index += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(index)));
  }, 5, 0, 15000, agc ? { targetRms: 4500, gateRms: 400, maxGain: 3 } : null);
  mixer.start();
  const phase = { t: 0 };
  for (let frame = 0; frame < 300; frame += 1) {
    mixer.push("speaker", Buffer.from(encoder.encode(burst(amp, 440, phase), 960)));
    await new Promise((resolve) => setTimeout(resolve, 8));
  }
  const gain = mixer.counters().perSource.speaker.agcGain;
  mixer.stop();
  encoder.delete();
  decoder.delete();
  const tail = levels.slice(-60);
  return { rms: Math.round(tail.reduce((sum, value) => sum + value, 0) / tail.length), peak, gain };
}

const rows = [];
for (const amp of [2000, 3200, 6000, 14000]) rows.push({ inputAmp: amp, off: await run(amp, false), on: await run(amp, true) });
console.log(JSON.stringify(rows));
const quiet = rows[0];
assert.ok(quiet.on.rms >= quiet.off.rms * 1.8, "a quiet speaker was not raised: " + JSON.stringify(quiet));
assert.ok(rows[3].on.rms <= rows[3].off.rms * 1.05, "a loud speaker was changed");
for (const row of rows) assert.ok(row.on.peak < 31000, "peak " + String(row.on.peak) + " is near full scale");
console.log("AGC_WITNESS_OK quiet " + String(quiet.off.rms) + " to " + String(quiet.on.rms) + " rms, loud " + String(rows[3].off.rms) + " to " + String(rows[3].on.rms));
