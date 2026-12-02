import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { resolve } from "node:path";
import OpusScript from "opusscript";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { SoundboardBoard } from "../dist/soundboard/board.js";
import { SbCommands } from "../dist/soundboard/commands.js";
import { ClipPlayer } from "../dist/soundboard/player.js";
import { RolesView } from "../dist/radio/schema.js";
import { OpusMixer } from "../dist/voice/mixer.js";

const RATE = 48000;
const CLIP_HZ = 1320;
const AMP = 16000;
const binary = resolve("test/fixtures/fake-ffmpeg.mjs");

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

function clipPcm(ms) {
  const samples = Math.round((RATE * ms) / 1000);
  const out = Buffer.alloc(samples * 4);
  for (let index = 0; index < samples; index += 1) {
    const value = Math.round(AMP * Math.sin((2 * Math.PI * CLIP_HZ * index) / RATE));
    out.writeInt16LE(value, index * 4);
    out.writeInt16LE(value, index * 4 + 2);
  }
  return out;
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await wait(20); }
  return check();
}

function interaction(userId, sub, clip) {
  const replies = [];
  const calls = [];
  const notices = [];
  return {
    replies,
    calls,
    notices,
    commandName: "sb",
    user: { id: userId },
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    options: { getSubcommand: () => sub, getString: () => clip, getFocused: () => "" },
    reply: async (options) => { calls.push("reply"); replies.push(options.content); },
    deferReply: async () => { calls.push("defer"); },
    editReply: async (options) => { calls.push("edit"); replies.push(options.content); },
    followUp: async (options) => { calls.push("followUp"); notices.push(options.content); },
    respond: async () => undefined
  };
}

async function run() {
  const good = clipPcm(900);
  const tampered = Buffer.from(good);
  tampered[1000] ^= 0xff;
  const blobs = { "/good": good, "/tampered": tampered, "/big": Buffer.alloc(1048577, 1), "/restricted": good, "/hidden": good, "/listed": good, "/array": good };
  const server = createServer((request, response) => {
    const body = blobs[request.url ?? ""];
    if (!body) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-length": body.length }).end(body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = "http://127.0.0.1:" + server.address().port;

  const ownerKey = generateSecretKey();
  const modKey = generateSecretKey();
  const adminKey = generateSecretKey();
  const memberKey = generateSecretKey();
  const owner = getPublicKey(ownerKey);
  const serverId = owner + ":discord-1";
  const roles = new RolesView(serverId);
  let stamp = Math.floor(Date.now() / 1000);
  roles.apply(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [getPublicKey(adminKey)], mods: [getPublicKey(modKey)] }) }, ownerKey));
  const handlers = new Map();
  const pool = { subscribe: (id, _filters, onEvent) => { handlers.set(id, onEvent); return null; } };
  const board = new SoundboardBoard(pool, serverId, roles);
  board.start();
  const entry = (id, name, path, bytes, allow = "all") => ({ id, name, url: base + path, sha256: sha(bytes), bytes: bytes.length, durMs: 900, order: 0, allow });
  const publishBoard = (key, clips) => handlers.get("zdb-soundboard-" + serverId)(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard:" + serverId]], content: JSON.stringify({ v: 1, clips }) }, key));
  const publishHide = (key, hidden) => handlers.get("zdb-soundboard-" + serverId)(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard-hide:" + serverId]], content: JSON.stringify({ v: 1, hidden }) }, key));
  const memberPub = getPublicKey(memberKey);
  publishBoard(memberKey, [
    entry("beep", "Beep", "/good", good),
    entry("tamper", "Tamper", "/tampered", good),
    { ...entry("big", "Big", "/big", Buffer.alloc(1048577, 1)), bytes: 5000 },
    { ...entry("quiet", "Quiet", "/good", good), volume: 0.5 },
    entry("admins", "AdminsOnly", "/restricted", good, "admins"),
    entry("secret", "Hidden", "/hidden", good),
    entry("pick", "Picked", "/array", good, [getPublicKey(adminKey)])
  ]);
  const forged = finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard:" + serverId]], content: JSON.stringify({ v: 1, clips: [entry("forged", "Forged", "/good", good)] }) }, generateSecretKey());
  forged.sig = forged.sig.replace(/^./, forged.sig[0] === "a" ? "b" : "a");
  handlers.get("zdb-soundboard-" + serverId)(forged);
  publishHide(memberKey, [memberPub + ":beep"]);
  publishHide(adminKey, [memberPub + ":secret"]);

  const outputs = { discord: [], zellous: [] };
  const decoders = { discord: new OpusScript(RATE, 2, OpusScript.Application.AUDIO), zellous: new OpusScript(RATE, 2, OpusScript.Application.AUDIO) };
  const collect = (side) => (opus) => {
    const pcm = Buffer.from(decoders[side].decode(opus));
    const mono = new Int16Array(960);
    for (let index = 0; index < 960; index += 1) mono[index] = pcm.readInt16LE(index * 4);
    outputs[side].push({ at: Date.now(), mono });
  };
  const toDiscord = new OpusMixer(collect("discord"), 20, 0);
  const toZellous = new OpusMixer(collect("zellous"), 20, 0);
  toDiscord.start();
  toZellous.start();
  const sink = { push: (id, pcm) => { const a = toDiscord.pushPcm(id, pcm, true); const b = toZellous.pushPcm(id, pcm, true); return a || b; }, drop: (id) => { toDiscord.drop(id); toZellous.drop(id); } };
  const player = new ClipPlayer(sink);
  const voice = { check: (userId) => userId === "100" ? { ok: true, channel: "General" } : userId === "200" ? { ok: false, reason: "NOT_IN_VOICE" } : userId === "300" ? { ok: false, reason: "CHANNEL_NOT_SERVED" } : { ok: false, reason: "CHANNEL_NOT_BRIDGED" } };
  const log = { info: () => undefined, warn: () => undefined };
  const make = (extra = {}) => new SbCommands(board, voice, player, log, { binary, allowPrivate: true, cooldownMs: 300, fetchTimeoutMs: 3000, roomCooldownMs: 0, ...extra });
  const bridgeKey = getPublicKey(generateSecretKey());
  const commands = make({ senderPubkey: bridgeKey, roomCooldownMs: 0 });
  const say = async (userId, sub, clip) => { const i = interaction(userId, sub, clip); await commands.handle(i); return i.replies[0]; };
  const window = (side, ms) => { const cutoff = Date.now() - ms; return outputs[side].filter((frame) => frame.at >= cutoff).flatMap((frame) => [...frame.mono]); };
  const result = {};
  try {
    result.list = await say("100", "list");
    {
      const quietReply = await say("100", "play", "Quiet");
      await until(() => player.busy(), 2000);
      await wait(450);
      result.quiet = { reply: quietReply, amplitude: amplitudeAt(window("zellous", 250), CLIP_HZ) };
      await until(() => !player.busy(), 3000);
      await wait(400);
    }
    const before = outputs.discord.length;
    const spoken = interaction("100", "play", "Beep");
    await commands.handle(spoken);
    result.playReply = spoken.replies[0];
    result.playCalls = spoken.calls.join();
    result.notice = spoken.notices.join();
    result.playStarted = await until(() => player.busy() && outputs.zellous.length > 20, 3000);
    await wait(500);
    const duringZ = window("zellous", 300);
    const duringD = window("discord", 300);
    result.audible = { zellous: amplitudeAt(duringZ, CLIP_HZ), discord: amplitudeAt(duringD, CLIP_HZ) };
    result.peak = Math.max(...duringZ.map(Math.abs), ...duringD.map(Math.abs));
    result.ended = await until(() => !player.busy() && toDiscord.counters().sources === 0 && toZellous.counters().sources === 0, 3000);
    result.sourcesAfter = toDiscord.counters().sources + toZellous.counters().sources;
    result.framesFromPlay = outputs.discord.length - before;
    await wait(400);
    const hold = { z: outputs.zellous.length, d: outputs.discord.length };
    await wait(300);
    result.framesAfterEnd = outputs.zellous.length - hold.z + outputs.discord.length - hold.d;
    const marks = { z: outputs.zellous.length, d: outputs.discord.length };
    const refusals = {};
    for (const [label, user, clip] of [["notInVoice", "200", "Beep"], ["notServed", "300", "Beep"], ["notBridged", "400", "Beep"], ["adminsOnly", "100", "AdminsOnly"], ["arrayAllow", "100", "Picked"], ["hiddenByAdmin", "100", "Hidden"], ["unknown", "100", "Nope"], ["forged", "100", "Forged"]]) {
      await wait(320);
      refusals[label] = await say(user, "play", clip);
    }
    result.refusals = refusals;
    const quiet = interaction("200", "play", "Beep");
    await commands.handle(quiet);
    result.refusalCalls = quiet.calls.join();
    for (const [label, clip] of [["tampered", "Tamper"], ["tooBig", "Big"]]) { await wait(320); refusals[label] = await say("100", "play", clip); }
    await wait(300);
    result.silentAfterRefusals = outputs.zellous.length - marks.z + outputs.discord.length - marks.d;
    await wait(320);
    const cooldownUser = make({ cooldownMs: 60000 });
    const first = interaction("100", "play", "Beep");
    await cooldownUser.handle(first);
    await wait(100);
    const second = interaction("100", "play", "Beep");
    await cooldownUser.handle(second);
    result.cooldown = second.replies[0];
    await until(() => !player.busy(), 3000);
    result.nonAdminHideIgnored = board.find("Beep").clip !== null;
    const strict = make({ allowPrivate: false });
    await wait(320);
    const privateAttempt = interaction("100", "play", "Beep");
    await until(() => !player.busy(), 2000);
    await strict.handle(privateAttempt);
    result.privateRefusedReply = privateAttempt.replies[0];
    result.privateErrors = strict.errors;
    const missing = make({ binary: "definitely-not-installed-ffmpeg" });
    const miss = interaction("100", "play", "Beep");
    await until(() => !player.busy(), 2000);
    await missing.handle(miss);
    result.decoderMissing = miss.replies[0];
    const publishMute = (key, muted) => handlers.get("zdb-soundboard-" + serverId)(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-soundboard-mute:" + serverId]], content: JSON.stringify({ v: 1, muted }) }, key));
    const bystander = getPublicKey(generateSecretKey());
    const tryPlay = async (cmd) => { await until(() => !player.busy(), 3000); await wait(320); const i = interaction("100", "play", "Beep"); await cmd.handle(i); return i.replies[0]; };
    publishMute(memberKey, [bystander]);
    publishMute(modKey, [bridgeKey, getPublicKey(adminKey)]);
    result.mute = {
      bridgeMuted: await tryPlay(make({ senderPubkey: bridgeKey })),
      memberMuteIgnored: await tryPlay(make({ senderPubkey: bystander })),
      modCannotMuteAdmin: await tryPlay(make({ senderPubkey: getPublicKey(adminKey) }))
    };
    const cap = make({ cooldownMs: 0, roomMaxPlays: 2, roomWindowMs: 60000 });
    result.cap = [await tryPlay(cap), await tryPlay(cap), await tryPlay(cap)];
    const roomCool = make({ cooldownMs: 0, roomCooldownMs: 60000 });
    result.roomCooldown = [await tryPlay(roomCool), await tryPlay(roomCool)];
    await until(() => !player.busy(), 3000);
    result.counts = { plays: commands.plays + cooldownUser.plays, errors: commands.errors, refusals: commands.refusals };
  } finally {
    player.stop();
    toDiscord.stop();
    toZellous.stop();
    decoders.discord.delete();
    decoders.zellous.delete();
    server.close();
    server.closeAllConnections?.();
  }
  return result;
}

export function judge(m) {
  const problems = [];
  if (!m.playStarted) problems.push("the clip never reached the mixers");
  if (m.playCalls !== "defer,edit,followUp" || !/played \*\*Beep\*\*/.test(m.notice ?? "")) problems.push("a play was not deferred first and announced once: " + m.playCalls + " " + m.notice);
  if (m.refusalCalls !== "defer,edit") problems.push("a refused play was announced or not deferred: " + m.refusalCalls);
  if (!/^Playing/.test(m.playReply ?? "")) problems.push("the play reply was " + m.playReply);
  if (!/^Playing/.test(m.quiet?.reply ?? "") || !(m.quiet.amplitude > AMP * 0.35 && m.quiet.amplitude < AMP * 0.65)) problems.push("a clip with volume 0.5 played at " + Math.round(m.quiet?.amplitude ?? 0) + " instead of about " + AMP / 2);
  if (!(m.audible.zellous > AMP * 0.6)) problems.push("the clip is not audible on the Zellous side: " + Math.round(m.audible.zellous));
  if (!(m.audible.discord > AMP * 0.6)) problems.push("the clip is not audible on the Discord side: " + Math.round(m.audible.discord));
  if (m.peak >= 31500) problems.push("peak " + m.peak + " is near full scale");
  if (!m.ended || m.sourcesAfter !== 0) problems.push("the clip source was left in the mixers: " + m.sourcesAfter);
  const expected = { notInVoice: /Join the bridged/, notServed: /not serving/, notBridged: /not bridged/, adminsOnly: /not allowed/, arrayAllow: /not allowed/, hiddenByAdmin: /No such clip/, unknown: /No such clip/, forged: /No such clip/, tampered: /could not be played \(CLIP_SHA_MISMATCH/, tooBig: /could not be played \(CLIP_TOO_LARGE/ };
  for (const [label, pattern] of Object.entries(expected)) if (!pattern.test(m.refusals[label] ?? "")) problems.push(label + " was not refused as expected: " + m.refusals[label]);
  if (!/muted by a moderator/.test(m.mute.bridgeMuted ?? "")) problems.push("a moderator mute of the bridge key did not stop the soundboard: " + m.mute.bridgeMuted);
  if (!/^Playing/.test(m.mute.memberMuteIgnored ?? "")) problems.push("a mute list signed by a member took effect: " + m.mute.memberMuteIgnored);
  if (!/^Playing/.test(m.mute.modCannotMuteAdmin ?? "")) problems.push("a moderator muted an admin: " + m.mute.modCannotMuteAdmin);
  if (!(/^Playing/.test(m.cap[0]) && /^Playing/.test(m.cap[1]) && /room is busy/.test(m.cap[2] ?? ""))) problems.push("the per-room cap did not admit two and refuse the third: " + JSON.stringify(m.cap));
  if (!(/^Playing/.test(m.roomCooldown[0]) && /Slow down/.test(m.roomCooldown[1] ?? ""))) problems.push("the room cooldown did not refuse the second play: " + JSON.stringify(m.roomCooldown));
  if (!/Slow down/.test(m.cooldown ?? "")) problems.push("a repeated play inside the cooldown was not refused");
  if (!m.nonAdminHideIgnored) problems.push("a hide list from a non-admin hid a clip");
  if (!/could not be played \(CLIP_URL_URL_PRIVATE_ADDRESS/.test(m.privateRefusedReply ?? "") || m.privateErrors !== 1) problems.push("a private-address clip url was not refused");
  if (!/ffmpeg/.test(m.decoderMissing ?? "")) problems.push("a missing decoder was not reported");
  if (m.silentAfterRefusals > 0) problems.push(m.silentAfterRefusals + " frames reached the mixers from refused commands");
  if (m.framesAfterEnd > 6) problems.push("frames kept flowing after the clip ended");
  if (!/Beep/.test(m.list ?? "") || !/restricted/.test(m.list ?? "") || /Forged/.test(m.list ?? "") || /Hidden/.test(m.list ?? "")) problems.push("the list shows the wrong clips: " + m.list);
  return problems;
}

async function main() {
  const result = await run();
  const problems = judge(result);
  console.log(JSON.stringify({ problems, audible: result.audible, peak: result.peak, sourcesAfter: result.sourcesAfter, refusals: result.refusals, cooldown: result.cooldown, counts: result.counts }));
  assert.deepEqual(problems, [], "soundboard witness failed: " + problems.join("; "));
  console.log("SB_WITNESS_OK clip " + CLIP_HZ + " Hz on both mixers, " + Object.keys(result.refusals).length + " refusals");
}

function selfTest() {
  const refusals = { notInVoice: "Join the bridged voice channel first.", notServed: "The bridge is not serving your voice channel right now.", notBridged: "Your voice channel is not bridged to Zellous.", adminsOnly: "You are not allowed to play that clip from Discord.", arrayAllow: "You are not allowed to play that clip from Discord.", hiddenByAdmin: "No such clip.", unknown: "No such clip.", forged: "No such clip.", tampered: "That clip could not be played (CLIP_SHA_MISMATCH).", tooBig: "That clip could not be played (CLIP_TOO_LARGE)." };
  const good = { playCalls: "defer,edit,followUp", notice: "🔊 <@100> played **Beep**", refusalCalls: "defer,edit", mute: { bridgeMuted: "The soundboard is muted by a moderator.", memberMuteIgnored: "Playing Beep.", modCannotMuteAdmin: "Playing Beep." }, cap: ["Playing Beep.", "Playing Beep.", "The room is busy, try again in a few seconds."], roomCooldown: ["Playing Beep.", "Slow down a moment."], list: "- Beep [beep]\n- (restricted) AdminsOnly", playReply: "Playing Beep.", quiet: { reply: "Playing Quiet.", amplitude: 8000 }, playStarted: true, audible: { zellous: 15000, discord: 15000 }, peak: 20000, ended: true, sourcesAfter: 0, framesAfterEnd: 0, refusals, cooldown: "Slow down a moment.", nonAdminHideIgnored: true, privateRefusedReply: "That clip could not be played (CLIP_URL_URL_PRIVATE_ADDRESS).", privateErrors: 1, decoderMissing: "Clips cannot be decoded here: the operator has not installed ffmpeg.", silentAfterRefusals: 0 };
  assert.deepEqual(judge(good), []);
  const cases = [
    [{ ...good, playStarted: false }, "never played"],
    [{ ...good, playCalls: "reply" }, "no defer"],
    [{ ...good, refusalCalls: "defer,edit,followUp" }, "refusal announced"],
    [{ ...good, mute: { ...good.mute, bridgeMuted: "Playing Beep." } }, "muted bridge still plays"],
    [{ ...good, mute: { ...good.mute, memberMuteIgnored: "The soundboard is muted by a moderator." } }, "member mute accepted"],
    [{ ...good, mute: { ...good.mute, modCannotMuteAdmin: "The soundboard is muted by a moderator." } }, "mod muted an admin"],
    [{ ...good, cap: ["Playing Beep.", "Playing Beep.", "Playing Beep."] }, "no room cap"],
    [{ ...good, roomCooldown: ["Playing Beep.", "Playing Beep."] }, "no room cooldown"],
    [{ ...good, quiet: { reply: "Playing Quiet.", amplitude: 16000 } }, "clip volume ignored"],
    [{ ...good, audible: { zellous: 100, discord: 15000 } }, "silent zellous side"],
    [{ ...good, audible: { zellous: 15000, discord: 100 } }, "silent discord side"],
    [{ ...good, peak: 32000 }, "clipping"],
    [{ ...good, sourcesAfter: 1 }, "source left"],
    [{ ...good, refusals: { ...refusals, adminsOnly: "Playing AdminsOnly." } }, "restricted clip played"],
    [{ ...good, refusals: { ...refusals, notInVoice: "Playing Beep." } }, "played outside voice"],
    [{ ...good, refusals: { ...refusals, notServed: "Playing Beep." } }, "played in an unserved channel"],
    [{ ...good, refusals: { ...refusals, tampered: "Playing Tamper." } }, "tampered blob played"],
    [{ ...good, refusals: { ...refusals, hiddenByAdmin: "Playing Hidden." } }, "hidden clip played"],
    [{ ...good, refusals: { ...refusals, forged: "Playing Forged." } }, "forged board accepted"],
    [{ ...good, cooldown: "Playing Beep." }, "no cooldown"],
    [{ ...good, nonAdminHideIgnored: false }, "non-admin hide accepted"],
    [{ ...good, privateErrors: 0 }, "private url accepted"],
    [{ ...good, silentAfterRefusals: 12 }, "audio from refused commands"],
    [{ ...good, list: "- Beep [beep]\n- Forged" }, "forged clip listed"]
  ];
  for (const [measured, label] of cases) assert.ok(judge(measured).length > 0, label + " was not caught");
  console.log("SB_WITNESS_SELF_TEST_OK " + cases.length);
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
