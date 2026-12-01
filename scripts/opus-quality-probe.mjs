import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import OpusScript from "opusscript";
import { createTunedEncoder } from "../dist/voice/mixer.js";

const RATE = 48000;
const FRAME = 960;

function biquadBandpass(freq, q) {
  const w = (2 * Math.PI * freq) / RATE;
  const alpha = Math.sin(w) / (2 * q);
  const b0 = alpha, b1 = 0, b2 = -alpha, a0 = 1 + alpha, a1 = -2 * Math.cos(w), a2 = 1 - alpha;
  return { b: [b0 / a0, b1 / a0, b2 / a0], a: [1, a1 / a0, a2 / a0], x: [0, 0], y: [0, 0] };
}

function runBiquad(filter, input) {
  const output = new Float64Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const y = filter.b[0] * input[i] + filter.b[1] * filter.x[0] + filter.b[2] * filter.x[1] - filter.a[1] * filter.y[0] - filter.a[2] * filter.y[1];
    filter.x[1] = filter.x[0]; filter.x[0] = input[i]; filter.y[1] = filter.y[0]; filter.y[0] = y;
    output[i] = y;
  }
  return output;
}

let seed = 12345;
function random() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }

function speechLike(seconds) {
  const total = Math.floor(seconds * RATE);
  const out = new Float64Array(total);
  const vowels = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [660, 1720, 2410]];
  let position = 0;
  let phase = 0;
  while (position < total) {
    const syllable = Math.floor((0.12 + random() * 0.14) * RATE);
    const pause = random() < 0.25 ? Math.floor((0.08 + random() * 0.2) * RATE) : 0;
    const vowel = vowels[Math.floor(random() * vowels.length)];
    const f0a = 95 + random() * 70, f0b = f0a * (0.8 + random() * 0.5);
    const source = new Float64Array(syllable);
    for (let i = 0; i < syllable; i += 1) {
      const t = i / syllable;
      const f0 = f0a + (f0b - f0a) * t;
      phase += (2 * Math.PI * f0) / RATE;
      let sample = 0;
      for (let h = 1; h <= 40; h += 1) sample += Math.sin(h * phase) / h;
      source[i] = sample * Math.sin(Math.PI * t) ** 0.7;
    }
    let voiced = new Float64Array(syllable);
    for (const [index, formant] of vowel.entries()) {
      const filtered = runBiquad(biquadBandpass(formant, 6 + index), source);
      for (let i = 0; i < syllable; i += 1) voiced[i] += filtered[i] * (1 / (index + 1));
    }
    const frication = new Float64Array(Math.floor(syllable * 0.35));
    const noise = new Float64Array(frication.length);
    for (let i = 0; i < noise.length; i += 1) noise[i] = random() * 2 - 1;
    const hiss = runBiquad(biquadBandpass(6500, 1.2), noise);
    for (let i = 0; i < frication.length; i += 1) frication[i] = hiss[i] * Math.sin(Math.PI * i / frication.length) * 2.5;
    for (let i = 0; i < syllable && position + i < total; i += 1) out[position + i] += voiced[i] * 0.06;
    for (let i = 0; i < frication.length && position + i < total; i += 1) out[position + i] += frication[i] * 0.05;
    position += syllable + pause;
  }
  return out;
}

function musicLike(seconds) {
  const total = Math.floor(seconds * RATE);
  const out = new Float64Array(total);
  const chords = [[220, 277.18, 329.63], [196, 246.94, 293.66], [174.61, 220, 261.63], [196, 246.94, 392]];
  for (let i = 0; i < total; i += 1) {
    const t = i / RATE;
    const chord = chords[Math.floor(t / 1.5) % chords.length];
    let sample = 0;
    for (const note of chord) for (let h = 1; h <= 12; h += 1) sample += Math.sin(2 * Math.PI * note * h * t) / (h * 1.4);
    out[i] = sample * 0.12 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 0.5 * t));
  }
  const noise = new Float64Array(total);
  for (let i = 0; i < total; i += 1) noise[i] = random() * 2 - 1;
  const hat = runBiquad(biquadBandpass(9000, 0.9), noise);
  for (let i = 0; i < total; i += 1) out[i] += hat[i] * 0.1 * Math.max(0, Math.sin(2 * Math.PI * 4 * (i / RATE))) ** 8;
  return out;
}

function toStereoPcm(mono) {
  let peak = 0;
  for (const value of mono) peak = Math.max(peak, Math.abs(value));
  const scale = peak > 0 ? 0.7 / peak : 1;
  const frames = Math.floor(mono.length / FRAME);
  const pcm = Buffer.alloc(frames * FRAME * 4);
  for (let i = 0; i < frames * FRAME; i += 1) {
    const sample = Math.round(mono[i] * scale * 32767);
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(Math.round(sample * 0.92), i * 4 + 2);
  }
  return pcm;
}

function readWav(path) {
  const data = readFileSync(path);
  assert.equal(data.toString("ascii", 0, 4), "RIFF");
  let offset = 12, channels = 1, rate = 0, bits = 16, body = null;
  while (offset < data.length - 8) {
    const id = data.toString("ascii", offset, offset + 4), size = data.readUInt32LE(offset + 4);
    if (id === "fmt ") { channels = data.readUInt16LE(offset + 10); rate = data.readUInt32LE(offset + 12); bits = data.readUInt16LE(offset + 22); }
    if (id === "data") { body = data.subarray(offset + 8, offset + 8 + size); break; }
    offset += 8 + size + (size % 2);
  }
  assert.ok(body && bits === 16 && rate === RATE, "the wav must be 16 bit 48 kHz");
  const frames = Math.floor(body.length / 2 / channels / FRAME) * FRAME;
  const pcm = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i += 1) { const l = body.readInt16LE(i * channels * 2); const r = channels > 1 ? body.readInt16LE(i * channels * 2 + 2) : l; pcm.writeInt16LE(l, i * 4); pcm.writeInt16LE(r, i * 4 + 2); }
  return pcm;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k += 1) {
      const wr = Math.cos(angle * k), wi = Math.sin(angle * k);
      const ur = re[i + k], ui = im[i + k];
      const vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi, vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
      re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
    }
  }
}

function leftChannel(pcm) {
  const out = new Float64Array(pcm.length / 4);
  for (let i = 0; i < out.length; i += 1) out[i] = pcm.readInt16LE(i * 4);
  return out;
}

function bestDelay(a, b) {
  let best = 0, bestScore = -Infinity;
  const length = Math.min(a.length, 96000);
  for (let delay = 0; delay <= 1600; delay += 1) {
    let score = 0;
    for (let i = 20000; i < length; i += 7) score += a[i] * b[i + delay];
    if (score > bestScore) { bestScore = score; best = delay; }
  }
  return best;
}

function snrDb(reference, decoded, delay) {
  let signal = 0, noise = 0;
  const end = Math.min(reference.length, decoded.length - delay);
  for (let i = 4800; i < end; i += 1) { const error = reference[i] - decoded[i + delay]; signal += reference[i] ** 2; noise += error ** 2; }
  return 10 * Math.log10(signal / Math.max(noise, 1e-9));
}

function logSpectralDistanceDb(reference, decoded, delay) {
  const size = 2048;
  const window = new Float64Array(size);
  for (let i = 0; i < size; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (size - 1));
  const bands = [[100, 500], [500, 2000], [2000, 5000], [5000, 8000], [8000, 12000], [12000, 16000], [16000, 20000]];
  const sums = bands.map(() => 0);
  let frames = 0;
  const end = Math.min(reference.length, decoded.length - delay) - size;
  for (let start = 4800; start < end; start += size) {
    const ar = new Float64Array(size), ai = new Float64Array(size), br = new Float64Array(size), bi = new Float64Array(size);
    for (let i = 0; i < size; i += 1) { ar[i] = reference[start + i] * window[i]; br[i] = decoded[start + i + delay] * window[i]; }
    fft(ar, ai); fft(br, bi);
    bands.forEach(([low, high], index) => {
      let pa = 1e-3, pb = 1e-3;
      for (let bin = Math.floor((low * size) / RATE); bin < Math.floor((high * size) / RATE); bin += 1) { pa += ar[bin] ** 2 + ai[bin] ** 2; pb += br[bin] ** 2 + bi[bin] ** 2; }
      sums[index] += Math.abs(10 * Math.log10(pa) - 10 * Math.log10(pb));
    });
    frames += 1;
  }
  return sums.map((sum) => sum / Math.max(frames, 1));
}

function trial(pcm, tuning, application = "audio") {
  const encoder = tuning ? createTunedEncoder(application, tuning) : new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
  const decoder = new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
  const decoded = [];
  let bytes = 0;
  let packets = 0;
  const started = process.hrtime.bigint();
  for (let offset = 0; offset + FRAME * 4 <= pcm.length; offset += FRAME * 4) {
    const packet = Buffer.from(encoder.encode(pcm.subarray(offset, offset + FRAME * 4), FRAME));
    bytes += packet.length;
    packets += 1;
    decoded.push(Buffer.from(decoder.decode(packet)));
  }
  const encodeMsPerFrame = Number(process.hrtime.bigint() - started) / 1e6 / packets;
  encoder.delete(); decoder.delete();
  const out = Buffer.concat(decoded);
  const a = leftChannel(pcm), b = leftChannel(out);
  const delay = bestDelay(a, b);
  const distance = logSpectralDistanceDb(a, b, delay);
  return { kbps: (bytes * 8 * 50) / packets / 1000, snr: snrDb(a, b, delay), lsdMean: distance.reduce((x, y) => x + y, 0) / distance.length, lsdHigh: (distance[4] + distance[5] + distance[6]) / 3, msPerFrame: encodeMsPerFrame, delay };
}

const base = { bitrate: 64000, complexity: 10, fec: true, lossPct: 5, dtx: false, vbr: true, constrained: true, signal: "auto", bandwidth: "full" };
const old = { label: "before: opusscript defaults (no CTL)", tuning: null };
const rows = [
  old,
  { label: "64 kbit/s unconstrained VBR (the old style, may exceed the target)", tuning: { ...base, bitrate: 64000, constrained: false } },
  { label: "96 kbit/s unconstrained VBR", tuning: { ...base, bitrate: 96000, constrained: false } },
  { label: "32 kbit/s, complexity 10", tuning: { ...base, bitrate: 32000 } },
  { label: "64 kbit/s, complexity 10 (typical Discord channel)", tuning: { ...base, bitrate: 64000 } },
  { label: "64 kbit/s, complexity 5", tuning: { ...base, bitrate: 64000, complexity: 5 } },
  { label: "96 kbit/s, complexity 10 (new default fallback)", tuning: { ...base, bitrate: 96000 } },
  { label: "96 kbit/s, no FEC, no loss plan", tuning: { ...base, bitrate: 96000, fec: false, lossPct: 0 } },
  { label: "128 kbit/s, complexity 10", tuning: { ...base, bitrate: 128000 } },
  { label: "192 kbit/s, complexity 10", tuning: { ...base, bitrate: 192000 } },
  { label: "256 kbit/s, complexity 10", tuning: { ...base, bitrate: 256000 } },
  { label: "96 kbit/s, signal voice, wide band (8 kHz)", tuning: { ...base, bitrate: 96000, signal: "voice", bandwidth: "wide" } }
];

const wavArg = process.argv.indexOf("--wav");
const samples = wavArg > 0 ? [{ name: "recorded " + process.argv[wavArg + 1], pcm: readWav(process.argv[wavArg + 1]) }] : [{ name: "speech-like (formant synthesis, 12 s)", pcm: toStereoPcm(speechLike(12)) }, { name: "music-like (chords plus hat, 12 s)", pcm: toStereoPcm(musicLike(12)) }];
const result = {};
const preciseBefore = (list) => list[0];
for (const sample of samples) {
  console.log("OPUS_QUALITY_SAMPLE " + sample.name);
  result[sample.name] = [];
  for (const row of rows) {
    const measured = trial(sample.pcm, row.tuning);
    result[sample.name].push({ label: row.label, ...measured });
    console.log("OPUS_QUALITY " + row.label + " | actual " + measured.kbps.toFixed(1) + " kbit/s | SNR " + measured.snr.toFixed(2) + " dB | log-spectral distance " + measured.lsdMean.toFixed(2) + " dB (above 8 kHz " + measured.lsdHigh.toFixed(2) + " dB) | encode " + measured.msPerFrame.toFixed(3) + " ms per 20 ms frame | delay " + String(measured.delay));
  }
}
for (const [name, list] of Object.entries(result)) {
  const at = (prefix) => list.find((row) => row.label.startsWith(prefix));
  assert.ok(at("256 kbit/s").snr > at("64 kbit/s, complexity 10").snr, name + ": more bits did not raise SNR");
  assert.ok(at("96 kbit/s, complexity 10").kbps <= 96 * 1.05, name + ": constrained VBR exceeded its target: " + String(at("96 kbit/s, complexity 10").kbps));
  assert.ok(list.every((row) => row.msPerFrame < 10), name + ": an encode took longer than half a frame budget");
}
console.log("OPUS_QUALITY_DONE samples=" + String(samples.length) + " rows=" + String(rows.length));
