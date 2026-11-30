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
  mixer.start();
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
  const encoders = { peer: new OpusScript(RATE, 2, OpusScript.Application.AUDIO), bystander: new OpusScript(RATE, 2, OpusScript.Application.AUDIO), muted: new OpusScript(RATE, 2, OpusScript.Application.AUDIO) };
  const phases = { peer: { t: 0 }, bystander: { t: 0 }, muted: { t: 0 } };
  const feeder = setInterval(() => {
    mixer.push(peer, Buffer.from(encoders.peer.encode(tonePcm(PEER_HZ, phases.peer), 960)));
    mixer.push("bystander", Buffer.from(encoders.bystander.encode(tonePcm(BYSTANDER_HZ, phases.bystander), 960)));
    mixer.push(muted, Buffer.from(encoders.muted.encode(tonePcm(MUTED_HZ, phases.muted), 960)));
  }, 20);
  const level = (hz, ms) => { const cutoff = Date.now() - ms; return amplitudeAt(frames.filter((frame) => frame.at >= cutoff).flatMap((frame) => [...frame.mono]), hz); };
  const result = { decisions: {} };
  try {
    await wait(800);
    result.baseline = { peer: level(PEER_HZ, 500), bystander: level(BYSTANDER_HZ, 500), muted: level(MUTED_HZ, 500) };
    const firstAt = Math.floor(Date.now() / 1000);
    result.decisions.first = play(peerKey, { v: 1, id: "beep", author, sha: sha("a") }, { at: firstAt });
    await wait(500);
    result.decisions.secondSameSecond = play(peerKey, { v: 1, id: "beep", author, sha: sha("a") }, { at: firstAt + 1 });
    await wait(400);
    result.silencedWindow = { peer: level(PEER_HZ, 400), bystander: level(BYSTANDER_HZ, 400) };
    await wait(2800);
    result.recovered = { peer: level(PEER_HZ, 500), bystander: level(BYSTANDER_HZ, 500) };
    const later = firstAt + 3;
    result.decisions.notAllowed = play(peerKey, { v: 1, id: "priv", author, sha: sha("b") }, { at: later });
    await wait(400);
    result.notAllowedWindow = { peer: level(PEER_HZ, 300), bystander: level(BYSTANDER_HZ, 300) };
    await wait(2800);
    result.decisions.hidden = play(peerKey, { v: 1, id: "hidden", author, sha: sha("c") });
    result.decisions.shaMismatch = play(peerKey, { v: 1, id: "beep", author, sha: sha("d") });
    result.decisions.missing = play(peerKey, { v: 1, id: "nope", author, sha: sha("a") });
    result.decisions.legacy = play(peerKey, { id: "beep" });
    result.decisions.muted = play(mutedKey, { v: 1, id: "beep", author, sha: sha("a") });
    await wait(300);
    result.mutedSilenced = silenced.some((item) => item.pubkey === muted) && level(MUTED_HZ, 250) < result.baseline.muted * 0.05;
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
    result.silenceLengths = { missing: result.decisions.missing.silenceMs, unknown: UNKNOWN_CLIP_MS + SILENCE_MARGIN_MS, sha: result.decisions.shaMismatch.silenceMs, known: 900 + SILENCE_MARGIN_MS };
    result.samples = Object.fromEntries(enforcer.samples().map((sample) => [sample.name, sample.value]));
    result.mixerSilenced = mixer.counters().silencedPackets;
    void soundHandler;
  } finally {
    clearInterval(feeder);
    enforcer.stop();
    mixer.stop();
    decoder.delete();
    for (const encoder of Object.values(encoders)) encoder.delete();
  }
  return result;
}

export function judge(m) {
  const problems = [];
  if (!(m.baseline.peer > AMP * 0.6 && m.baseline.bystander > AMP * 0.6)) problems.push("the baseline is not audible: " + JSON.stringify(m.baseline));
  if (!m.decisions.first?.admitted) problems.push("a valid first play was refused: " + JSON.stringify(m.decisions.first));
  if (m.decisions.secondSameSecond?.admitted || m.decisions.secondSameSecond?.reason !== "cooldown") problems.push("a second play in the same second was not refused for cooldown: " + JSON.stringify(m.decisions.secondSameSecond));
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
  console.log(JSON.stringify({ problems, baseline: result.baseline, silencedWindow: result.silencedWindow, recovered: result.recovered, cap: result.cap, silenceLengths: result.silenceLengths, samples: result.samples, mixerSilenced: result.mixerSilenced }));
  assert.deepEqual(problems, [], "sound witness failed: " + problems.join("; "));
  console.log("SOUND_WITNESS_OK silenced sender " + Math.round(result.silencedWindow.peer) + " against baseline " + Math.round(result.baseline.peer) + ", bystander " + Math.round(result.silencedWindow.bystander) + " against " + Math.round(result.baseline.bystander));
}

function selfTest() {
  const side = { peer: 9000, bystander: 9000 };
  const ok = { admitted: true, reason: "ok", silenceMs: 0 };
  const no = (reason, ms = 2400) => ({ admitted: false, reason, silenceMs: ms });
  const good = { baseline: side, silencedWindow: { peer: 10, bystander: 9000, muted: 10 }, recovered: side, notAllowedWindow: { peer: 10, bystander: 9000 }, decisions: { first: ok, secondSameSecond: no("cooldown"), notAllowed: no("not allowed"), hidden: no("hidden"), shaMismatch: no("sha"), missing: no("missing", 16500), legacy: no("legacy"), muted: no("muted") }, mutedSilenced: true, ignored: { stale: null, otherServer: null, self: null }, cap: ["ok", "ok", "ok", "ok", "ok", "ok", "busy"], silenceLengths: { missing: 16500, unknown: 16500, sha: 2400, known: 2400 }, samples: { "sound.plays_admitted": 1, "sound.plays_refused_rate": 1, "sound.plays_refused_rules": 6, "sound.senders_silenced": 7 }, mixerSilenced: 400 };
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
    [{ ...good, mixerSilenced: 0 }, "nothing dropped"]
  ];
  for (const [measured, label] of cases) assert.ok(judge(measured).length > 0, label + " was not caught");
  console.log("SOUND_WITNESS_SELF_TEST_OK " + cases.length);
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
