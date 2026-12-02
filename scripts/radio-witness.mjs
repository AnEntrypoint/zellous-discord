import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import OpusScript from "opusscript";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { RADIO_DEFAULTS, RadioController } from "../dist/radio/controller.js";
import { makeRadioSink } from "../dist/radio/sink.js";
import { OpusMixer } from "../dist/voice/mixer.js";

const RATE = 48000;
const HZ = 523;
const OTHER_HZ = 1700;
const AMP = 16000;
const fakeBinary = resolve("test/fixtures/fake-ffmpeg.mjs");
const roomId = "zellous0123456789abcdef";

function amplitudeAt(samples, hz) {
  let re = 0;
  let im = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const angle = (2 * Math.PI * hz * index) / RATE;
    re += samples[index] * Math.cos(angle);
    im += samples[index] * Math.sin(angle);
  }
  return samples.length === 0 ? 0 : (2 * Math.sqrt(re * re + im * im)) / samples.length;
}

function sinePcm(frames, state) {
  const out = Buffer.alloc(960 * 4 * frames);
  for (let sample = 0; sample < 960 * frames; sample += 1) {
    const value = Math.round(AMP * Math.sin(state.t));
    state.t += (2 * Math.PI * HZ) / RATE;
    out.writeInt16LE(value, sample * 4);
    out.writeInt16LE(value, sample * 4 + 2);
  }
  return out;
}

function wavHeader() {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(0xffffffff, 4); header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22); header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(0xffffffff, 40);
  return header;
}

function startStreamServer() {
  const server = createServer((request, response) => {
    const state = { t: 0 };
    response.writeHead(200, { "content-type": request.url?.startsWith("/wav") ? "audio/wav" : "application/octet-stream" });
    if (request.url?.startsWith("/wav")) response.write(wavHeader());
    let waiting = false;
    const timer = setInterval(() => {
      if (waiting) return;
      if (!response.write(sinePcm(5, state))) { waiting = true; response.once("drain", () => { waiting = false; }); }
    }, 50);
    request.on("close", () => clearInterval(timer));
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ server, port: server.address().port })));
}

function rig(binary, served, fetchMode = "ffmpeg") {
  const ownerKey = generateSecretKey();
  const adminKey = generateSecretKey();
  const memberKey = generateSecretKey();
  const owner = getPublicKey(ownerKey);
  const serverId = owner + ":discord-1";
  const handlers = new Map();
  const pool = { subscribe: (id, _filters, onEvent) => { handlers.set(id, onEvent); return null; }, unsubscribe: (id) => { handlers.delete(id); } };
  const outputs = { discord: { frames: [], decoder: new OpusScript(RATE, 2, OpusScript.Application.AUDIO) }, zellous: { frames: [], decoder: new OpusScript(RATE, 2, OpusScript.Application.AUDIO) } };
  const collect = (side) => (opus) => {
    const pcm = Buffer.from(outputs[side].decoder.decode(opus));
    const mono = new Int16Array(960);
    for (let index = 0; index < 960; index += 1) mono[index] = pcm.readInt16LE(index * 4);
    outputs[side].frames.push({ at: Date.now(), mono });
  };
  const toDiscord = new OpusMixer(collect("discord"), 20, 0);
  const toZellous = new OpusMixer(collect("zellous"), 20, 0);
  toDiscord.start();
  toZellous.start();
  const state = { served };
  const refused = { discord: 0, zellous: 0 };
  for (const [side, mixer] of [["discord", toDiscord], ["zellous", toZellous]]) {
    const push = mixer.pushPcm.bind(mixer);
    mixer.pushPcm = (...args) => { const taken = push(...args); if (!taken) refused[side] += 1; return taken; };
  }
  const sink = makeRadioSink(() => state.served, toDiscord, toZellous);
  const log = { info: () => undefined, warn: () => undefined };
  const options = { ...RADIO_DEFAULTS, binary, fetchMode, allowPrivate: true, reconcileMs: 50, backoffBaseMs: 40, backoffMaxMs: 80, startupTimeoutMs: 1500, stallTimeoutMs: 1500, healthyAfterMs: 600000 };
  const controller = new RadioController(pool, serverId, () => new Map([[roomId, "General"]]), sink, log, options);
  controller.start();
  let stamp = Math.floor(Date.now() / 1000);
  const sign = (key, content, extra = {}) => finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-radio:" + roomId], ["s", serverId]], content: JSON.stringify({ v: 1, name: "Test FM", ...content }) }, key);
  const publish = (key, content) => handlers.get("zdb-radio-" + serverId)(sign(key, content));
  const makeAdmin = () => handlers.get("zdb-roles-" + serverId)(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [getPublicKey(adminKey)], mods: [] }) }, ownerKey));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await controller.stop();
    toDiscord.stop();
    toZellous.stop();
    outputs.discord.decoder.delete();
    outputs.zellous.decoder.delete();
  };
  return { ownerKey, adminKey, memberKey, controller, outputs, refused, toDiscord, toZellous, state, publish, makeAdmin, stop };
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await wait(20); }
  return check();
}

function level(side, hz, ms) {
  const cutoff = Date.now() - ms;
  const recent = side.frames.filter((frame) => frame.at >= cutoff);
  const median = (values) => values.length === 0 ? 0 : [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  return { amplitude: median(recent.map((frame) => amplitudeAt(frame.mono, hz))), other: median(recent.map((frame) => amplitudeAt(frame.mono, OTHER_HZ))), frames: recent.length };
}

function lastFrameAge(side) {
  const last = side.frames[side.frames.length - 1];
  return last ? Date.now() - last.at : Infinity;
}

function decodersRunning(marker) {
  const out = spawnSync("pgrep", ["-af", marker]);
  return out.stdout.toString().split("\n").filter((line) => line && !line.includes("pgrep")).length;
}

export function judge(m) {
  const problems = [];
  for (const side of ["discord", "zellous"]) {
    if (!(m.playing[side].amplitude > AMP * 0.7)) problems.push("the radio is not audible on the " + side + " side: " + Math.round(m.playing[side].amplitude));
    if (!(m.playing[side].amplitude > m.playing[side].other * 20)) problems.push("the " + side + " side does not carry " + HZ + " Hz as its dominant frequency");
    const ratio = m.half[side].amplitude / m.playing[side].amplitude;
    if (!(ratio > 0.4 && ratio < 0.6)) problems.push("volume 0.5 changed the " + side + " level by " + ratio.toFixed(2) + " instead of about 0.5");
    if (m.afterNonAdmin[side].amplitude < m.half[side].amplitude * 0.8) problems.push("a non-admin event changed the " + side + " audio");
    if (m.unserved[side].frames > 0) problems.push("radio frames reached the " + side + " mixer while the channel was not served");
  }
  for (const side of ["discord", "zellous"]) if (!(m.refused[side] <= 3)) problems.push("the " + side + " mixer dropped " + m.refused[side] + " radio frames");
  if (m.nonAdminAccepted) problems.push("a non-admin config was accepted");
  if (!(m.offMs <= 2000)) problems.push("off took " + m.offMs + " ms");
  if (m.sourcesAfterOff !== 0) problems.push(m.sourcesAfterOff + " mixer sources left after off");
  if (m.decodersAfterOff !== 0) problems.push(m.decodersAfterOff + " decoder processes left after off");
  if (m.decodersAfterStop !== 0) problems.push(m.decodersAfterStop + " decoder processes left after stop");
  if (m.failure.state !== "failed") problems.push("an unreachable stream ended in state " + m.failure.state);
  if (!m.failure.features.includes("radio-stream-failed")) problems.push("the unreachable stream is not in the health features");
  if (!(m.failure.restarts >= 1 && m.failure.restarts <= RADIO_DEFAULTS.maxConsecutiveFailures)) problems.push("restarts are not bounded: " + m.failure.restarts);
  if (m.failure.restartsLater !== m.failure.restarts) problems.push("restarts kept growing after the cap");
  if (!m.failure.metricFailed) problems.push("the failed stream is not in the metrics");
  if (!m.missing.features.includes("radio-decoder-missing") || m.missing.state !== "decoder-missing") problems.push("a missing decoder is not reported as radio-decoder-missing");
  return problems;
}

async function measure(binary, kind, mode = "ffmpeg") {
  const { server, port } = await startStreamServer();
  const id = "w" + Math.random().toString(36).slice(2, 8);
  const url = "http://127.0.0.1:" + port + (kind === "wav" ? "/wav" : mode === "bridge" ? "/pcm" : "/http") + "?id=" + id;
  const marker = mode === "bridge" ? "pipe:0 -vn" : "id=" + id;
  const r = rig(binary, "General", mode);
  const result = { kind };
  try {
    r.makeAdmin();
    r.publish(r.adminKey, { on: true, url, volume: 1 });
    assert.ok(await until(() => r.outputs.discord.frames.length > 40 && r.outputs.zellous.frames.length > 40, 8000), "no audio reached the mixers: " + JSON.stringify(r.controller.snapshot()));
    await wait(1200);
    result.playing = { discord: level(r.outputs.discord, HZ, 800), zellous: level(r.outputs.zellous, HZ, 800) };
    r.publish(r.ownerKey, { on: true, url, volume: 0.5 });
    await wait(1800);
    result.half = { discord: level(r.outputs.discord, HZ, 600), zellous: level(r.outputs.zellous, HZ, 600) };
    const before = r.controller.snapshot();
    r.publish(r.memberKey, { on: false, url: url + "&evil=1", volume: 1 });
    await wait(1200);
    result.nonAdminAccepted = r.controller.snapshot().config?.signer === getPublicKey(r.memberKey).slice(0, 8) || r.controller.snapshot().state !== before.state;
    result.afterNonAdmin = { discord: level(r.outputs.discord, HZ, 600), zellous: level(r.outputs.zellous, HZ, 600) };
    result.refused = { ...r.refused };
    r.state.served = "Other";
    await wait(1200);
    const marks = { discord: r.outputs.discord.frames.length, zellous: r.outputs.zellous.frames.length };
    await wait(900);
    result.unserved = { discord: { frames: r.outputs.discord.frames.length - marks.discord }, zellous: { frames: r.outputs.zellous.frames.length - marks.zellous } };
    r.state.served = "General";
    assert.ok(await until(() => lastFrameAge(r.outputs.discord) < 100, 6000), "radio did not resume when the channel was served again");
    const offAt = Date.now();
    r.publish(r.adminKey, { on: false, url, volume: 0.5 });
    await until(() => r.toDiscord.counters().sources === 0 && r.toZellous.counters().sources === 0 && decodersRunning(marker) === 0 && lastFrameAge(r.outputs.discord) > 150, 5000);
    result.offMs = Date.now() - offAt;
    result.sourcesAfterOff = r.toDiscord.counters().sources + r.toZellous.counters().sources;
    result.decodersAfterOff = decodersRunning(marker);
    r.publish(r.adminKey, { on: true, url, volume: 0.5 });
    assert.ok(await until(() => r.controller.snapshot().state === "playing", 6000));
    await r.stop();
    await wait(200);
    result.decodersAfterStop = decodersRunning(marker);
  } finally {
    server.close();
    server.closeAllConnections?.();
    await r.stop().catch(() => undefined);
  }
  const failing = rig(binary, "General", mode);
  try {
    failing.makeAdmin();
    failing.publish(failing.ownerKey, { on: true, url: "http://127.0.0.1:9/fail", volume: 1 });
    await until(() => failing.controller.snapshot().state === "failed", 8000);
    const snapshot = failing.controller.snapshot();
    const samples = failing.controller.samples();
    await wait(500);
    result.failure = { state: snapshot.state, features: failing.controller.features(), restarts: snapshot.restarts, restartsLater: failing.controller.snapshot().restarts, lastError: snapshot.lastError, metricFailed: samples.find((sample) => sample.name === "radio.stream_failed")?.value === 1 };
  } finally {
    await failing.stop();
  }
  const missing = rig("no-such-ffmpeg-installed", "General", mode);
  try {
    missing.makeAdmin();
    missing.publish(missing.ownerKey, { on: true, url, volume: 1 });
    await wait(500);
    result.missing = { features: missing.controller.features(), state: missing.controller.snapshot().state };
  } finally {
    await missing.stop();
  }
  return result;
}

function realDecoder() {
  const candidate = process.env.RADIO_WITNESS_FFMPEG ?? "ffmpeg";
  const probe = spawnSync(candidate, ["-version"]);
  return probe.status === 0 ? candidate : null;
}

async function main() {
  const bridgeResult = await measure(fakeBinary, "pcm", "bridge");
  const bridgeProblems = judge(bridgeResult);
  console.log(JSON.stringify({ decoder: "fake-ffmpeg fed by the bridge fetch", problems: bridgeProblems, offMs: bridgeResult.offMs, full: { discord: Math.round(bridgeResult.playing.discord.amplitude), zellous: Math.round(bridgeResult.playing.zellous.amplitude) } }));
  assert.deepEqual(bridgeProblems, [], "radio witness failed in bridge fetch mode: " + bridgeProblems.join("; "));
  const fakeResult = await measure(fakeBinary, "pcm");
  const fakeProblems = judge(fakeResult);
  console.log(JSON.stringify({ decoder: "fake-ffmpeg over http", problems: fakeProblems, offMs: fakeResult.offMs, failure: fakeResult.failure, half: { discord: Math.round(fakeResult.half.discord.amplitude), zellous: Math.round(fakeResult.half.zellous.amplitude) }, full: { discord: Math.round(fakeResult.playing.discord.amplitude), zellous: Math.round(fakeResult.playing.zellous.amplitude) } }));
  assert.deepEqual(fakeProblems, [], "radio witness failed with the stand-in decoder: " + fakeProblems.join("; "));
  const real = realDecoder();
  if (!real) { console.log("RADIO_WITNESS_REAL_DECODER_SKIPPED no ffmpeg on PATH and RADIO_WITNESS_FFMPEG unset"); console.log("RADIO_WITNESS_OK stand-in"); return; }
  const realResult = await measure(real, "wav", "bridge");
  const realProblems = judge(realResult);
  console.log(JSON.stringify({ decoder: "real ffmpeg fed by the bridge fetch " + execFileSync(real, ["-version"]).toString().split("\n")[0].slice(0, 40), problems: realProblems, offMs: realResult.offMs, full: { discord: Math.round(realResult.playing.discord.amplitude), zellous: Math.round(realResult.playing.zellous.amplitude) } }));
  assert.deepEqual(realProblems, [], "radio witness failed with real ffmpeg: " + realProblems.join("; "));
  console.log("RADIO_WITNESS_OK stand-in and real ffmpeg");
}

function selfTest() {
  const side = { amplitude: 15000, other: 100, frames: 40 };
  const half = { amplitude: 7500, other: 50, frames: 40 };
  const good = { playing: { discord: side, zellous: side }, half: { discord: half, zellous: half }, afterNonAdmin: { discord: half, zellous: half }, unserved: { discord: { frames: 0 }, zellous: { frames: 0 } }, nonAdminAccepted: false, refused: { discord: 0, zellous: 0 }, offMs: 500, sourcesAfterOff: 0, decodersAfterOff: 0, decodersAfterStop: 0, failure: { state: "failed", features: ["radio-stream-failed"], restarts: 5, restartsLater: 5, metricFailed: true }, missing: { features: ["radio-decoder-missing"], state: "decoder-missing" } };
  assert.deepEqual(judge(good), []);
  const cases = [
    [{ ...good, playing: { ...good.playing, zellous: { ...side, amplitude: 10 } } }, "silent zellous side"],
    [{ ...good, playing: { ...good.playing, discord: { ...side, other: 15000 } } }, "wrong dominant frequency"],
    [{ ...good, half: { discord: side, zellous: half } }, "volume not applied"],
    [{ ...good, afterNonAdmin: { discord: { ...half, amplitude: 0 }, zellous: half } }, "non-admin changed audio"],
    [{ ...good, unserved: { discord: { frames: 30 }, zellous: { frames: 0 } } }, "radio in the wrong channel"],
    [{ ...good, nonAdminAccepted: true }, "non-admin accepted"],
    [{ ...good, refused: { discord: 0, zellous: 30 } }, "radio frames dropped"],
    [{ ...good, offMs: 4000 }, "slow off"],
    [{ ...good, sourcesAfterOff: 1 }, "source left in mixer"],
    [{ ...good, decodersAfterOff: 1 }, "decoder left after off"],
    [{ ...good, decodersAfterStop: 1 }, "decoder left after stop"],
    [{ ...good, failure: { ...good.failure, state: "backoff" } }, "never failed"],
    [{ ...good, failure: { ...good.failure, features: [] } }, "silent failure in health"],
    [{ ...good, failure: { ...good.failure, restarts: 40, restartsLater: 41 } }, "unbounded restarts"],
    [{ ...good, failure: { ...good.failure, metricFailed: false } }, "silent failure in metrics"],
    [{ ...good, missing: { features: [], state: "idle" } }, "missing decoder unreported"]
  ];
  for (const [measured, label] of cases) assert.ok(judge(measured).length > 0, label + " was not caught");
  console.log("RADIO_WITNESS_SELF_TEST_OK " + cases.length);
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
