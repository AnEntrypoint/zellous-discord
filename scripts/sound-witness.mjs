import assert from "node:assert/strict";
import OpusScript from "opusscript";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { SoundboardBoard } from "../dist/soundboard/board.js";
import { SoundEnforcer, UNKNOWN_CLIP_MS, SILENCE_MARGIN_MS } from "../dist/soundboard/enforce.js";
import { RolesView } from "../dist/radio/schema.js";
import { OpusMixer } from "../dist/voice/mixer.js";

const RATE = 48000;
const PEER_HZ = 1320;
const BYSTANDER_HZ = 440;
const MUTED_HZ = 2200;
const AMP = 9000;
const roomId = "zellous0123456789abcdef";
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const WINDOW_FRAMES = 25;
const CHUNK_FRAMES = 10;
const STALL_MS = 8000;
const BASELINE_DEADLINE_MS = 30000;
const MIN_SLACK_MS = 5000;
const MAX_SLACK_MS = 30000;
const PUMP_CATCHUP_FRAMES = 10;
const LOOP_FRAMES = 50;
const CODEC_TAIL_FRAMES = 2;
const hann = Float64Array.from({ length: 960 }, (_, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / 960));

function frameAmplitude(mono, hz) {
  let re = 0;
  let im = 0;
  for (let index = 0; index < mono.length; index += 1) {
    const angle = (2 * Math.PI * hz * index) / RATE;
    re += hann[index] * mono[index] * Math.cos(angle);
    im += hann[index] * mono[index] * Math.sin(angle);
  }
  return (4 * Math.sqrt(re * re + im * im)) / mono.length;
}

export function levelOf(frames, hz) {
  return frames.length === 0 ? 0 : frames.reduce((total, frame) => total + frameAmplitude(frame.mono, hz), 0) / frames.length;
}

export function loudestChunk(frames, hz) {
  let loudest = 0;
  for (let from = 0; from < frames.length; from += CHUNK_FRAMES) loudest = Math.max(loudest, levelOf(frames.slice(from, from + CHUNK_FRAMES), hz));
  return loudest;
}

export async function until(label, done, deadline, alive, clock = { now: () => Date.now(), wait }) {
  for (;;) {
    if (done()) return true;
    const failure = alive();
    if (failure) throw new Error("sound witness gave up waiting for " + label + ": " + failure);
    if (clock.now() > deadline) return false;
    await clock.wait(20);
  }
}

function tonePcm(hz, phase) {
  const pcm = Buffer.alloc(960 * 4);
  for (let sample = 0; sample < 960; sample += 1) {
    const value = Math.round(AMP * Math.sin(phase.t));
    phase.t += (2 * Math.PI * hz) / RATE;
    pcm.writeInt16LE(value, sample * 4);
    pcm.writeInt16LE(value, sample * 4 + 2);
  }
  return pcm;
}

async function run() {
  const ownerKey = generateSecretKey();
  const adminKey = generateSecretKey();
  const modKey = generateSecretKey();
  const authorKey = generateSecretKey();
  const peerKey = generateSecretKey();
  const mutedKey = generateSecretKey();
  const owner = getPublicKey(ownerKey);
  const serverId = owner + ":discord-1";
  const peer = getPublicKey(peerKey);
  const author = getPublicKey(authorKey);
  const muted = getPublicKey(mutedKey);
  let stamp = Math.floor(Date.now() / 1000);
  const roles = new RolesView(serverId);
  roles.apply(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [getPublicKey(adminKey)], mods: [getPublicKey(modKey)] }) }, ownerKey));
  const handlers = new Map();
  const pool = { subscribe: (id, _filters, onEvent) => { handlers.set(id, onEvent); return null; }, unsubscribe: (id) => { handlers.delete(id); } };
  const board = new SoundboardBoard(pool, serverId, roles);
  board.start();
  const sha = (letter) => letter.repeat(64);
  const clip = (id, shaLetter, allow = "all") => ({ id, name: id, url: "https://blob.example/" + id, sha256: sha(shaLetter), bytes: 1000, durMs: 900, volume: 1, order: 0, allow });
  const boardHandler = handlers.get("zdb-soundboard-" + serverId);
  boardHandler(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard:" + serverId]], content: JSON.stringify({ v: 1, clips: [clip("beep", "a"), clip("priv", "b", "admins"), clip("hidden", "c")] }) }, authorKey));
  boardHandler(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard-hide:" + serverId]], content: JSON.stringify({ v: 1, hidden: [author + ":hidden"] }) }, adminKey));
  boardHandler(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard-mute:" + serverId]], content: JSON.stringify({ v: 1, muted: [muted] }) }, modKey));

  const frames = [];
  const decoder = new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
  const mixer = new OpusMixer((opus) => {
    const pcm = Buffer.from(decoder.decode(opus));
    const mono = new Int16Array(960);
    for (let index = 0; index < 960; index += 1) mono[index] = pcm.readInt16LE(index * 4);
    frames.push({ at: Date.now(), mono });
  }, 20, 0);
  const silenced = [];
  const selfKey = Uint8Array.from(Buffer.alloc(32, 7));
  const enforcer = new SoundEnforcer(pool, serverId, () => new Map([[roomId, "General"]]), board, roles, (pubkey, ms) => { silenced.push({ pubkey, ms }); mixer.silence(pubkey, ms); }, { info: () => undefined }, getPublicKey(selfKey));
  enforcer.start();
  const soundHandler = handlers.get("zdb-sound-" + serverId);
  const play = (key, content, options = {}) => {
    const created = options.at ?? Math.floor(Date.now() / 1000);
    const event = finalizeEvent({ kind: 30078, created_at: created, tags: [["d", "zellous-sound:" + roomId], ["s", options.s ?? serverId]], content: JSON.stringify(content) }, key);
    return enforcer.observe(event);
  };
  const looped = (hz) => {
    const encoder = new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
    const phase = { t: 0 };
    const packets = Array.from({ length: LOOP_FRAMES }, () => Buffer.from(encoder.encode(tonePcm(hz, phase), 960)));
    encoder.delete();
    return packets;
  };
  const tracks = [[peer, looped(PEER_HZ)], ["bystander", looped(BYSTANDER_HZ)], [muted, looped(MUTED_HZ)]];
  const began = performance.now();
  let sent = 0;
  let pumpError = "";
  const pump = setInterval(() => {
    const due = Math.floor((performance.now() - began) / 20);
    sent = Math.max(sent, due - PUMP_CATCHUP_FRAMES);
    try {
      for (; sent < due; sent += 1) {
        for (const [sourceId, packets] of tracks) mixer.push(sourceId, packets[sent % LOOP_FRAMES]);
        mixer.tick();
      }
    } catch (error) {
      pumpError = String(error?.message ?? error);
    }
  }, 10);
  const startedAt = Date.now();
  const alive = () => {
    if (pumpError) return "the audio pump failed: " + pumpError;
    const silentFor = Date.now() - (frames.at(-1)?.at ?? startedAt);
    return silentFor > STALL_MS ? "the mixer emitted nothing for " + silentFor + " ms" : "";
  };
  const lastWindow = (from) => frames.slice(from).slice(-WINDOW_FRAMES);
  const levels = (window) => ({ peer: levelOf(window, PEER_HZ), bystander: levelOf(window, BYSTANDER_HZ), muted: levelOf(window, MUTED_HZ) });
  const result = { decisions: {}, timing: {} };
  try {
    await until("an audible baseline", () => frames.length >= WINDOW_FRAMES && levelOf(lastWindow(0), PEER_HZ) > AMP * 0.6 && levelOf(lastWindow(0), BYSTANDER_HZ) > AMP * 0.6, startedAt + BASELINE_DEADLINE_MS, alive);
    result.baseline = levels(lastWindow(0));
    result.timing.baselineMs = Date.now() - startedAt;
    const slack = Math.min(MAX_SLACK_MS, Math.max(MIN_SLACK_MS, result.timing.baselineMs * 10));
    result.timing.slackMs = slack;
    const silencedBy = async (label, key, content, options) => {
      const from = frames.length;
      const asked = Date.now();
      const decision = play(key, content, options);
      const ends = asked + (decision?.silenceMs ?? 0);
      const inside = () => frames.slice(from + CODEC_TAIL_FRAMES).filter((frame) => frame.at < ends);
      await until(label, () => inside().length >= WINDOW_FRAMES || Date.now() >= ends, ends + slack, alive);
      return { decision, asked, ends, from, inside };
    };
    const firstAt = Math.floor(Date.now() / 1000);
    result.decisions.first = play(peerKey, { v: 1, id: "beep", author, sha: sha("a") }, { at: firstAt });
    const second = await silencedBy("frames inside the silence", peerKey, { v: 1, id: "beep", author, sha: sha("a") }, { at: firstAt + 1 });
    result.decisions.secondSameSecond = second.decision;
    const back = () => lastWindow(frames.findIndex((frame, index) => index >= second.from && frame.at >= second.ends));
    const returned = () => frames.length > second.from && frames.at(-1).at >= second.ends && back().length >= WINDOW_FRAMES && levelOf(back(), PEER_HZ) >= result.baseline.peer * 0.7;
    const cameBack = await until("the silenced sender to come back", returned, second.ends + slack, alive);
    result.timing.cameBackMs = Date.now() - second.asked;
    result.silencedWindow = { frames: second.inside().length, peer: loudestChunk(second.inside(), PEER_HZ), bystander: levelOf(second.inside(), BYSTANDER_HZ) };
    result.recovered = levels(cameBack ? back() : lastWindow(second.from));
    const refused = await silencedBy("frames inside the not-allowed silence", peerKey, { v: 1, id: "priv", author, sha: sha("b") }, { at: Math.max(firstAt + 3, Math.floor(Date.now() / 1000)) });
    result.decisions.notAllowed = refused.decision;
    result.notAllowedWindow = { frames: refused.inside().length, peer: loudestChunk(refused.inside(), PEER_HZ), bystander: levelOf(refused.inside(), BYSTANDER_HZ) };
    result.decisions.hidden = play(peerKey, { v: 1, id: "hidden", author, sha: sha("c") });
    result.decisions.shaMismatch = play(peerKey, { v: 1, id: "beep", author, sha: sha("d") });
    result.decisions.missing = play(peerKey, { v: 1, id: "nope", author, sha: sha("a") });
    result.decisions.legacy = play(peerKey, { id: "beep" });
    const mute = await silencedBy("frames after the muted play", mutedKey, { v: 1, id: "beep", author, sha: sha("a") });
    result.decisions.muted = mute.decision;
    result.mutedSilenced = silenced.some((item) => item.pubkey === muted) && mute.inside().length >= CHUNK_FRAMES && loudestChunk(mute.inside(), MUTED_HZ) < result.baseline.muted * 0.05;
    result.ignored = {
      stale: play(authorKey, { v: 1, id: "beep", author, sha: sha("a") }, { at: Math.floor(Date.now() / 1000) - 20 }),
      otherServer: play(authorKey, { v: 1, id: "beep", author, sha: sha("a") }, { s: owner + ":other" }),
      self: play(selfKey, { v: 1, id: "beep", author, sha: sha("a") })
    };
    const senders = Array.from({ length: 7 }, () => generateSecretKey());
    const stampNow = Math.floor(Date.now() / 1000) + 3600;
    void stampNow;
    result.cap = [];
    const capClip = { v: 1, id: "beep", author, sha: sha("a") };
    const capEnforcer = new SoundEnforcer(pool, serverId, () => new Map([[roomId, "General"]]), board, roles, () => undefined, { info: () => undefined });
    for (const key of senders) result.cap.push(capEnforcer.observe(finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-sound:" + roomId], ["s", serverId]], content: JSON.stringify(capClip) }, key))?.reason);
    const dropping = Date.now();
    await until("the mixer to drop the silenced packets", () => mixer.counters().silencedPackets > 50, dropping + slack, alive);
    result.silenceLengths = { missing: result.decisions.missing.silenceMs, unknown: UNKNOWN_CLIP_MS + SILENCE_MARGIN_MS, sha: result.decisions.shaMismatch.silenceMs, known: 900 + SILENCE_MARGIN_MS };
    result.samples = Object.fromEntries(enforcer.samples().map((sample) => [sample.name, sample.value]));
    result.mixerSilenced = mixer.counters().silencedPackets;
    void soundHandler;
  } finally {
    clearInterval(pump);
    enforcer.stop();
    mixer.stop();
    decoder.delete();
  }
  return result;
}

export function judge(m) {
  const problems = [];
  if (!(m.baseline.peer > AMP * 0.6 && m.baseline.bystander > AMP * 0.6)) problems.push("the baseline is not audible: " + JSON.stringify(m.baseline));
  if (!m.decisions.first?.admitted) problems.push("a valid first play was refused: " + JSON.stringify(m.decisions.first));
  if (m.decisions.secondSameSecond?.admitted || m.decisions.secondSameSecond?.reason !== "cooldown") problems.push("a second play in the same second was not refused for cooldown: " + JSON.stringify(m.decisions.secondSameSecond));
  for (const [name, window] of [["silence", m.silencedWindow], ["not-allowed silence", m.notAllowedWindow]]) if (!(window.frames >= CHUNK_FRAMES)) problems.push("the mixer produced only " + window.frames + " frames inside the " + name);
  if (m.silencedWindow.peer > m.baseline.peer * 0.05) problems.push("the refused sender is still audible at the Discord-bound mix: " + Math.round(m.silencedWindow.peer));
  if (m.silencedWindow.bystander < m.baseline.bystander * 0.8 || m.silencedWindow.bystander > m.baseline.bystander * 1.2) problems.push("the bystander left its baseline during the silence: " + Math.round(m.silencedWindow.bystander) + " against " + Math.round(m.baseline.bystander));
  if (m.recovered.peer < m.baseline.peer * 0.7) problems.push("the sender did not come back after the silence window: " + Math.round(m.recovered.peer));
  if (m.decisions.notAllowed?.admitted || m.decisions.notAllowed?.reason !== "not allowed") problems.push("a clip the player may not play was admitted: " + JSON.stringify(m.decisions.notAllowed));
  if (m.notAllowedWindow.peer > m.baseline.peer * 0.05) problems.push("a not-allowed play did not silence the sender");
  if (m.notAllowedWindow.bystander < m.baseline.bystander * 0.8) problems.push("a not-allowed play changed the bystander");
  for (const [name, reason] of [["hidden", "hidden"], ["shaMismatch", "sha"], ["missing", "missing"], ["legacy", "legacy"], ["muted", "muted"]]) if (m.decisions[name]?.admitted || m.decisions[name]?.reason !== reason) problems.push(name + " was not refused as " + reason + ": " + JSON.stringify(m.decisions[name]));
  if (!m.mutedSilenced) problems.push("the muted sender was not silenced");
  if (m.silenceLengths.missing !== m.silenceLengths.unknown) problems.push("an unknown clip was silenced for " + m.silenceLengths.missing + " ms instead of " + m.silenceLengths.unknown);
  if (m.silenceLengths.sha !== m.silenceLengths.known) problems.push("a known clip was silenced for " + m.silenceLengths.sha + " ms instead of " + m.silenceLengths.known);
  if (m.ignored.stale !== null || m.ignored.otherServer !== null || m.ignored.self !== null) problems.push("a stale, other-server or self event was not ignored");
  const admitted = m.cap.filter((reason) => reason === "ok").length;
  if (admitted !== 6 || m.cap[6] !== "busy") problems.push("the room cap admitted " + admitted + " plays and answered " + m.cap[6] + " for the seventh");
  if (!(m.samples["sound.plays_admitted"] === 1 && m.samples["sound.plays_refused_rate"] === 1 && m.samples["sound.plays_refused_rules"] >= 6 && m.samples["sound.senders_silenced"] >= 7)) problems.push("the counters do not match the decisions: " + JSON.stringify(m.samples));
  if (!(m.mixerSilenced > 50)) problems.push("the mixer dropped only " + m.mixerSilenced + " packets");
  return problems;
}

async function main() {
  const result = await run();
  const problems = judge(result);
  console.log("timing " + JSON.stringify(result.timing));
  console.log(JSON.stringify({ problems, baseline: result.baseline, silencedWindow: result.silencedWindow, recovered: result.recovered, cap: result.cap, silenceLengths: result.silenceLengths, samples: result.samples, mixerSilenced: result.mixerSilenced }));
  assert.deepEqual(problems, [], "sound witness failed: " + problems.join("; "));
  console.log("SOUND_WITNESS_OK silenced sender " + Math.round(result.silencedWindow.peer) + " against baseline " + Math.round(result.baseline.peer) + ", bystander " + Math.round(result.silencedWindow.bystander) + " against " + Math.round(result.baseline.bystander));
}

async function waitSelfTest() {
  let now = 0;
  const clock = { now: () => now, wait: async (ms) => { now += ms; } };
  assert.equal(await until("success", () => now >= 100, 1000, () => "", clock), true);
  assert.ok(now < 200, "a success did not end the wait");
  now = 0;
  assert.equal(await until("never", () => false, 1000, () => "", clock), false);
  now = 0;
  await assert.rejects(until("a dead party", () => false, 60000, () => (now >= 100 ? "the mixer stopped" : ""), clock), /the mixer stopped/);
  assert.ok(now < 200, "a failed party did not end the wait");
  const tone = (hz, silentEvery) => { const phase = { t: 0 }; return Array.from({ length: 50 }, (_, index) => { const pcm = tonePcm(hz, phase); const mono = new Int16Array(960); for (let sample = 0; sample < 960; sample += 1) mono[sample] = pcm.readInt16LE(sample * 4); return { mono: silentEvery && index % silentEvery === 0 ? new Int16Array(960) : mono }; }).filter((_, index) => index % 7 !== 3); };
  assert.ok(Math.abs(levelOf(tone(PEER_HZ, 0), PEER_HZ) - AMP) < AMP * 0.02, "skipped frames changed the level of a steady tone");
  assert.ok(levelOf(tone(PEER_HZ, 0), BYSTANDER_HZ) < AMP * 0.01);
  assert.ok(levelOf(tone(PEER_HZ, 2), PEER_HZ) < AMP * 0.6, "a half-silent tone read as present");
}

async function selfTest() {
  await waitSelfTest();
  const side = { peer: 9000, bystander: 9000 };
  const ok = { admitted: true, reason: "ok", silenceMs: 0 };
  const no = (reason, ms = 2400) => ({ admitted: false, reason, silenceMs: ms });
  const good = { baseline: side, silencedWindow: { frames: 25, peer: 10, bystander: 9000 }, recovered: side, notAllowedWindow: { frames: 25, peer: 10, bystander: 9000 }, decisions: { first: ok, secondSameSecond: no("cooldown"), notAllowed: no("not allowed"), hidden: no("hidden"), shaMismatch: no("sha"), missing: no("missing", 16500), legacy: no("legacy"), muted: no("muted") }, mutedSilenced: true, ignored: { stale: null, otherServer: null, self: null }, cap: ["ok", "ok", "ok", "ok", "ok", "ok", "busy"], silenceLengths: { missing: 16500, unknown: 16500, sha: 2400, known: 2400 }, samples: { "sound.plays_admitted": 1, "sound.plays_refused_rate": 1, "sound.plays_refused_rules": 6, "sound.senders_silenced": 7 }, mixerSilenced: 400 };
  assert.deepEqual(judge(good), []);
  const cases = [
    [{ ...good, silencedWindow: { ...good.silencedWindow, peer: 8000 } }, "refused sender still audible"],
    [{ ...good, silencedWindow: { ...good.silencedWindow, bystander: 2000 } }, "bystander dropped"],
    [{ ...good, recovered: { peer: 0, bystander: 9000 } }, "never recovered"],
    [{ ...good, decisions: { ...good.decisions, secondSameSecond: ok } }, "no cooldown"],
    [{ ...good, decisions: { ...good.decisions, notAllowed: ok } }, "not-allowed admitted"],
    [{ ...good, decisions: { ...good.decisions, hidden: ok } }, "hidden admitted"],
    [{ ...good, decisions: { ...good.decisions, muted: ok } }, "muted admitted"],
    [{ ...good, decisions: { ...good.decisions, shaMismatch: ok } }, "sha mismatch admitted"],
    [{ ...good, ignored: { ...good.ignored, stale: ok } }, "stale handled"],
    [{ ...good, cap: ["ok", "ok", "ok", "ok", "ok", "ok", "ok"] }, "no room cap"],
    [{ ...good, silenceLengths: { ...good.silenceLengths, missing: 2400 } }, "wrong unknown silence length"],
    [{ ...good, samples: { ...good.samples, "sound.senders_silenced": 0 } }, "no metric"],
    [{ ...good, mixerSilenced: 0 }, "nothing dropped"],
    [{ ...good, silencedWindow: { ...good.silencedWindow, frames: 0 } }, "no frames inside the silence"]
  ];
  for (const [measured, label] of cases) assert.ok(judge(measured).length > 0, label + " was not caught");
  console.log("SOUND_WITNESS_SELF_TEST_OK " + cases.length);
}

if (process.argv.includes("--self-test")) await selfTest();
else await main();
