import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { WebSocket } from "ws";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { requireOwnerKey, resolveServerId, ownerHex } from "../dist/identity.js";
import { zellousVoiceRoomId } from "../dist/voice/presence.js";
import { discordRequestWithToken } from "../dist/discord-rest.js";

const TONE_HZ = 523;
const TONE_URL = process.env.RADIO_LIVE_URL ?? "https://raw.githubusercontent.com/AnEntrypoint/zellous-discord/main/docs/assets/radio-tone-523.mp3";
const HOLD_MS = Number(process.env.RADIO_LIVE_HOLD_MS ?? 50000);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function until(check, ms, step = 100) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value; if (Date.now() > end) return null; await sleep(step); }
}

async function publish(relays, event) {
  let accepted = 0;
  await Promise.all(relays.map((url) => new Promise((done) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.terminate(); done(); }, 6000);
    socket.on("open", () => socket.send(JSON.stringify(["EVENT", event])));
    socket.on("message", (raw) => { try { const message = JSON.parse(String(raw)); if (message[0] === "OK" && message[1] === event.id) { if (message[2]) accepted += 1; clearTimeout(timer); socket.close(); done(); } } catch { return; } });
    socket.on("error", () => { clearTimeout(timer); done(); });
  })));
  return accepted;
}

function readEvents(relays, filter, ms) {
  const found = new Map();
  return Promise.all(relays.map((url) => new Promise((done) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.terminate(); done(); }, ms);
    socket.on("open", () => socket.send(JSON.stringify(["REQ", "chk", filter])));
    socket.on("message", (raw) => { try { const message = JSON.parse(String(raw)); if (message[0] === "EVENT") found.set(message[2].id, message[2]); if (message[0] === "EOSE") { clearTimeout(timer); socket.close(); done(); } } catch { return; } });
    socket.on("error", () => { clearTimeout(timer); done(); });
  }))).then(() => [...found.values()]);
}

function side(snapshot, name) {
  const entry = snapshot?.voiceAudio?.[name]?.perSource?.radio;
  return entry ? { rms: entry.recentRms, hz: entry.dominantHz, ago: entry.lastAudibleAgoMs } : null;
}

async function radio() {
  if (process.env.LIVE_TONE_OK !== "1") { console.error("RADIO_LIVE_CHECK_REFUSED this would transmit audio into the live bridged room; only run it when the owner has said in the conversation that a tone may play now, then set LIVE_TONE_OK=1"); process.exit(2); }
  const config = loadConfigFromEnvFile();
  const secret = requireOwnerKey(config);
  const serverId = resolveServerId(config, ownerHex(config));
  const base = "http://127.0.0.1:" + String(config.healthPort);
  const health = async () => { const response = await fetch(base + "/health", { signal: AbortSignal.timeout(2500) }).catch(() => null); return response ? await response.json() : null; };
  const before = await health();
  assert.ok(before, "the live service does not answer /health");
  assert.ok(before.radio?.decoder?.found, "no decoder on the live service");
  assert.ok(["idle", "off"].includes(before.radio.state), "the live radio is not idle: " + before.radio.state);
  const channel = before.zellousVoiceBridge?.channel;
  assert.ok(channel, "the live bridge serves no voice channel");
  const probe = spawnSync("curl", ["-sI", "-m", "10", TONE_URL]);
  assert.match(probe.stdout.toString(), /HTTP\/[0-9.]+ 200/, "the tone url is not reachable");
  const roomId = zellousVoiceRoomId(serverId, channel);
  let stamp = Math.floor(Date.now() / 1000);
  const sign = (content) => { stamp = Math.max(stamp + 1, Math.floor(Date.now() / 1000)); return finalizeEvent({ kind: 30078, created_at: stamp, tags: [["d", "zellous-radio:" + roomId], ["s", serverId]], content: JSON.stringify({ v: 1, ...content }) }, secret); };
  const times = { start: new Date().toISOString() };
  const onAccepted = await publish(config.nostrRelays, sign({ on: true, url: TONE_URL, name: "Tone test", volume: 0.2 }));
  times.onPublished = new Date().toISOString();
  const playing = await until(async () => { const h = await health(); return h?.radio.state === "playing" && side(h, "discordToZellous") && side(h, "zellousToDiscord") ? h : null; }, 30000, 250);
  assert.ok(playing, "the live radio never started: " + JSON.stringify((await health())?.radio));
  times.playing = new Date().toISOString();
  await sleep(Math.max(0, HOLD_MS - 5000));
  const during = await health();
  const measured = { discordToZellous: side(during, "discordToZellous"), zellousToDiscord: side(during, "zellousToDiscord"), state: during.radio.state, signer: during.radio.config?.signer, volume: during.radio.config?.volume, host: during.radio.config?.urlHost };
  const offStart = Date.now();
  const offAccepted = await publish(config.nostrRelays, sign({ on: false, url: "", name: "", volume: 0.2 }));
  times.offPublished = new Date().toISOString();
  let acceptedAt = null;
  let goneAt = null;
  const end = Date.now() + 15000;
  while (Date.now() < end && goneAt === null) {
    const h = await health();
    if (h && acceptedAt === null && h.radio.config?.on === false) acceptedAt = Date.now();
    if (h && acceptedAt !== null && !side(h, "discordToZellous") && !side(h, "zellousToDiscord")) goneAt = Date.now();
    await sleep(40);
  }
  times.off = new Date().toISOString();
  const countDecoders = () => spawnSync("pgrep", ["-f", "bin/ffmpeg .*pipe:0 -vn"]).stdout.toString().split("\n").filter((line) => line.trim()).length;
  const settled = await until(async () => { const h = await health(); return h && h.radio.state === "off" && countDecoders() === 0 ? h : null; }, 4000, 100);
  times.settled = new Date().toISOString();
  const after = settled ?? (await health());
  const decoders = countDecoders();
  const problems = [];
  for (const name of ["discordToZellous", "zellousToDiscord"]) {
    const value = measured[name];
    if (!value || value.ago === null || value.ago > 1000) problems.push(name + " was silent when judged, last audible " + String(value?.ago) + " ms ago");
    if (!value || !(value.rms > 1500 && value.rms < 3500)) problems.push(name + " level " + String(value?.rms) + " is not about 0.2 of the tone");
    if (!value || value.hz === null || Math.abs(value.hz - TONE_HZ) > TONE_HZ * 0.06) problems.push(name + " frequency " + String(value?.hz));
  }
  if (measured.signer !== getPublicKey(secret).slice(0, 8)) problems.push("the playing config was not signed by the owner key");
  if (measured.volume !== 0.2) problems.push("volume " + String(measured.volume));
  const offMs = goneAt !== null && acceptedAt !== null ? goneAt - acceptedAt : null;
  if (offMs === null || offMs > 2000) problems.push("off took " + String(offMs));
  if (!["off", "idle"].includes(after.radio.state)) problems.push("state after off " + after.radio.state);
  if (decoders !== 0) problems.push(String(decoders) + " decoder processes left");
  console.log("RADIO_LIVE_CHECK " + JSON.stringify({ times, relaysAcceptedOn: onAccepted, relaysAcceptedOff: offAccepted, channel, measured, offMs, offEndToEndMs: goneAt === null ? null : goneAt - offStart, stateAfter: after.radio.state, decodersLeft: decoders, problems }));
  assert.deepEqual(problems, [], "live radio check failed: " + problems.join("; "));
  console.log("RADIO_LIVE_CHECK_OK");
}

async function sbInfo() {
  const config = loadConfigFromEnvFile();
  const serverId = resolveServerId(config, ownerHex(config));
  const app = await discordRequestWithToken(config.discordToken.reveal(), "GET", "/oauth2/applications/@me");
  const commands = await discordRequestWithToken(config.discordToken.reveal(), "GET", "/applications/" + app.id + "/guilds/" + config.discordGuildId + "/commands");
  const sb = commands.find((command) => command.name === "sb");
  const boards = await readEvents(config.nostrRelays, { kinds: [30078], "#d": ["zellous-soundboard:" + serverId] }, 8000);
  const health = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health").then((r) => r.json());
  const clipCounts = boards.map((event) => { try { return (JSON.parse(event.content).clips ?? []).length; } catch { return 0; } });
  console.log("SB_LIVE_INFO " + JSON.stringify({ commandRegistered: Boolean(sb), subcommands: sb ? sb.options.map((option) => option.name) : [], boardEvents: boards.length, clipsOnBoard: clipCounts.reduce((sum, count) => sum + count, 0), voiceActivity: health.voiceActivity, served: health.zellousVoiceBridge?.channel, registration: health.soundboard?.registration }));
}

const command = process.argv[2];
if (command === "radio") await radio();
else if (command === "sb-info") await sbInfo();
else { console.log("usage: radio-live-check.mjs radio | sb-info"); process.exit(2); }
