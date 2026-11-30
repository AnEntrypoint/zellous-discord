import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

const ROOT = process.env.RADIO_PROBE_DIR ?? "/config/workspace/tmp/zdb-radio-probe";
const HEALTH_PORT = Number(process.env.RADIO_PROBE_HEALTH_PORT ?? 8798);
const STREAM_PORT = Number(process.env.RADIO_PROBE_STREAM_PORT ?? 18993);
const TONE_HZ = 523;
const ROOM_NAME = "radio-probe";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const hexBytes = (hex) => Uint8Array.from(Buffer.from(hex, "hex"));

function keyFile(name) {
  const path = join(ROOT, name);
  if (!existsSync(path)) {
    mkdirSync(ROOT, { recursive: true, mode: 0o700 });
    const hex = randomBytes(32).toString("hex");
    writeFileSync(path, JSON.stringify({ hex, pubkey: getPublicKey(hexBytes(hex)) }), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return JSON.parse(readFileSync(path, "utf8"));
}

const info = () => JSON.parse(readFileSync(join(ROOT, "probe.json"), "utf8"));

async function roomIdFor(serverId, name) {
  const { zellousVoiceRoomId } = await import("../dist/voice/presence.js");
  return zellousVoiceRoomId(serverId, name);
}

async function publishEvent(relays, event) {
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

let stamp = Math.floor(Date.now() / 1000);

function signed(secret, tags, content) {
  stamp = Math.max(stamp + 1, Math.floor(Date.now() / 1000));
  return finalizeEvent({ kind: 30078, created_at: stamp, tags, content: JSON.stringify(content) }, secret);
}

async function publishRoles(meta, admins) {
  const owner = keyFile("owner-key.json");
  return publishEvent(meta.relays, signed(hexBytes(owner.hex), [["d", "zellous-roles:" + meta.serverId]], { admins, mods: [] }));
}

async function publishRadio(meta, secret, config) {
  return publishEvent(meta.relays, signed(secret, [["d", "zellous-radio:" + meta.roomId], ["s", meta.serverId]], { v: 1, name: "Probe FM", ...config }));
}

async function health() {
  const response = await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/health", { signal: AbortSignal.timeout(2000) }).catch(() => null);
  return response ? await response.json() : null;
}

async function metric(name) {
  const response = await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/metrics", { signal: AbortSignal.timeout(2000) }).catch(() => null);
  if (!response) return null;
  const line = (await response.text()).split("\n").find((item) => item.startsWith(name + " "));
  return line ? Number(line.split(" ")[1]) : null;
}

function radioSide(snapshot, side) {
  const entry = snapshot?.voiceAudio?.[side]?.perSource?.radio;
  return entry ? { rms: entry.recentRms, hz: entry.dominantHz, audible: entry.audible, ago: entry.lastAudibleAgoMs } : null;
}

async function untilTrue(check, ms, step = 50) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

async function streamServer() {
  const binary = process.env.RADIO_FFMPEG ?? "ffmpeg";
  const server = createServer((request, response) => {
    if (request.url !== "/station.mp3") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "audio/mpeg", "cache-control": "no-store" });
    const child = spawn(binary, ["-v", "error", "-re", "-f", "lavfi", "-i", "sine=frequency=" + String(TONE_HZ) + ":sample_rate=44100", "-c:a", "libmp3lame", "-b:a", "64k", "-ac", "2", "-f", "mp3", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
    child.stdout.pipe(response);
    const stop = () => { child.kill("SIGKILL"); };
    request.on("close", stop);
    response.on("close", stop);
  });
  server.listen(STREAM_PORT, "127.0.0.1");
  process.on("SIGTERM", () => { server.close(); process.exit(0); });
}

async function up() {
  const owner = keyFile("owner-key.json");
  const admin = keyFile("admin-key.json");
  const state = join(ROOT, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const serverId = owner.pubkey + ":radio-probe";
  const roomId = await roomIdFor(serverId, ROOM_NAME);
  const { Ledger } = await import("../dist/ledger.js");
  const ledgerPath = join(state, "bridge-ledger.jsonl");
  if (!existsSync(ledgerPath)) {
    const ledger = new Ledger(ledgerPath);
    const now = Date.now();
    ledger.appendEvent(ledger.basicEvent("bridge", "900000000000000001", "room.upsert", 1, { room: { roomId: "room-900000000000000001", discordId: "900000000000000001", zellousId: "zellous-900000000000000001", serverId, guildId: "367741339393327104", type: "voice", parentId: null, position: 0, name: ROOM_NAME, topic: null, discordType: 2, categoryId: null, channelHash: null, nsfw: false, bitrate: 64000, userLimit: 0, rateLimitPerUser: 0, permissionOverwrites: [], archived: false, locked: false, autoArchiveDuration: null, invitable: null, contentVersion: 1, tombstone: false, createdAt: now, updatedAt: now, deletedAt: null } }));
  }
  const logFd = openSync(join(ROOT, "probe.log"), "a", 0o600);
  const env = { ...process.env, ZDBRIDGE_PROBE: "1", ZDBRIDGE_PROBE_DISCORD_MOCK: "1", BRIDGE_STATE_DIR: state, BRIDGE_PRIVATE_KEY_HEX: owner.hex, ZELLOUS_SERVER_OWNER_HEX: owner.pubkey, HEALTH_PORT: String(HEALTH_PORT), ZELLOUS_SERVER_ID: "auto", ZELLOUS_SERVER_D_TAG: "radio-probe", RADIO_ALLOW_PRIVATE_HOSTS: "true", VOICE_PROBE_HZ: String(TONE_HZ), DISCORD_VOICE_TOKENS: "", RELAY_BUDGET_FILE: join(ROOT, "budget.log"), ALERT_TICK_MS: "1000", LOG_LEVEL: "info" };
  const service = spawn(process.execPath, ["dist/cli.js", "serve"], { env, stdio: ["ignore", logFd, logFd], detached: true });
  service.unref();
  const streamer = spawn(process.execPath, [new URL(import.meta.url).pathname, "stream-server"], { env: process.env, stdio: "ignore", detached: true });
  streamer.unref();
  const ready = await untilTrue(async () => { const h = await health(); return h && h.radio ? h : null; }, 60000, 500);
  assert.ok(ready, "the probe instance did not answer /health, see " + join(ROOT, "probe.log"));
  const relays = ready.relays.configured;
  const meta = { serverId, roomName: ROOM_NAME, roomId, radioDTag: "zellous-radio:" + roomId, relays, healthPort: HEALTH_PORT, streamUrl: "http://127.0.0.1:" + String(STREAM_PORT) + "/station.mp3", adminPubkey: admin.pubkey, adminKeyFile: join(ROOT, "admin-key.json"), servicePid: service.pid, streamPid: streamer.pid, ownerPubkey: owner.pubkey, startedAt: new Date().toISOString() };
  writeFileSync(join(ROOT, "probe.json"), JSON.stringify(meta, null, 1), { mode: 0o600 });
  const accepted = await publishRoles(meta, [admin.pubkey]);
  console.log("RADIO_PROBE_UP " + JSON.stringify({ ...meta, rolesRelaysAccepted: accepted, serving: ready.zellousVoiceBridge?.channel ?? null, decoder: ready.radio.decoder.found }));
}

async function addAdmin(hex) {
  assert.match(hex ?? "", /^[0-9a-f]{64}$/, "usage: radio-probe.mjs add-admin <64 hex pubkey>");
  const meta = info();
  const admin = keyFile("admin-key.json");
  const accepted = await publishRoles(meta, [...new Set([admin.pubkey, hex])]);
  console.log("RADIO_PROBE_ADMIN_ADDED relaysAccepted=" + String(accepted));
}

async function down() {
  const meta = info();
  for (const pid of [meta.servicePid, meta.streamPid]) { try { process.kill(pid, "SIGTERM"); } catch { continue; } }
  await sleep(1500);
  for (const pid of [meta.servicePid, meta.streamPid]) { try { process.kill(pid, "SIGKILL"); } catch { continue; } }
  console.log("RADIO_PROBE_DOWN");
}

export function judge(m) {
  const problems = [];
  for (const side of ["discordToZellous", "zellousToDiscord"]) {
    const full = m.full[side];
    if (!full || full.ago === null || full.ago > 1000) problems.push("the " + side + " mixer was silent when judged, last audible " + String(full?.ago) + " ms ago");
    else if (!full || !(full.rms > 1500)) problems.push("no decoded radio energy in the " + side + " mixer: " + JSON.stringify(full));
    else if (full.hz === null || Math.abs(full.hz - TONE_HZ) > TONE_HZ * 0.06) problems.push("the " + side + " mixer carries " + String(full.hz) + " Hz, not " + String(TONE_HZ));
    const half = m.half[side];
    const ratio = full && half && full.rms > 0 ? half.rms / full.rms : 0;
    if (!(ratio > 0.4 && ratio < 0.6)) problems.push("volume 0.5 changed the " + side + " level by " + ratio.toFixed(2));
    if (m.afterNonAdmin[side] === null || m.afterNonAdmin[side].ago === null || m.afterNonAdmin[side].ago > 1000 || m.afterNonAdmin[side].rms < (half?.rms ?? 0) * 0.8) problems.push("a non-admin event changed the " + side + " audio");
  }
  if (m.nonAdminAccepted) problems.push("a non-admin config was accepted");
  if (m.offMs === null || m.offMs > 2000) problems.push("off took " + String(m.offMs) + " ms after the bridge accepted it");
  if (m.sourcesAfterOff !== 0) problems.push("radio sources left in the mixers after off: " + String(m.sourcesAfterOff));
  if (m.failure.state !== "failed") problems.push("an unreachable stream ended in state " + String(m.failure.state));
  if (!m.failure.features.includes("radio-stream-failed")) problems.push("the unreachable stream is not a health feature");
  if (m.failure.metric !== 1) problems.push("the unreachable stream is not in the metrics");
  if (!(m.failure.restarts >= 1 && m.failure.restarts <= 5)) problems.push("restarts are not bounded: " + String(m.failure.restarts));
  if (m.failure.restartsLater !== m.failure.restarts) problems.push("restarts kept growing after the cap");
  return problems;
}

async function witness() {
  const meta = info();
  const owner = hexBytes(keyFile("owner-key.json").hex);
  const stranger = generateSecretKey();
  const ownerPub = getPublicKey(owner).slice(0, 8);
  const base = await health();
  assert.ok(base, "probe not running");
  assert.equal(base.zellousVoiceBridge?.channel, ROOM_NAME, "the probe is not serving the radio room: " + String(base.zellousVoiceBridge?.channel));
  assert.ok(base.radio.decoder.found, "no decoder on the probe PATH");
  const result = {};
  await publishRadio(meta, owner, { on: true, url: meta.streamUrl, volume: 1 });
  const playing = await untilTrue(async () => { const h = await health(); return h?.radio.state === "playing" && radioSide(h, "discordToZellous") && radioSide(h, "zellousToDiscord") ? h : null; }, 40000, 250);
  assert.ok(playing, "the radio never reached both mixers: " + JSON.stringify((await health())?.radio));
  await sleep(2500);
  const h1 = await health();
  result.full = { discordToZellous: radioSide(h1, "discordToZellous"), zellousToDiscord: radioSide(h1, "zellousToDiscord") };
  result.signer = h1.radio.config?.signer;
  await publishRadio(meta, owner, { on: true, url: meta.streamUrl, volume: 0.5 });
  await untilTrue(async () => (await health())?.radio.config?.volume === 0.5, 15000, 100);
  await sleep(3000);
  const h2 = await health();
  result.half = { discordToZellous: radioSide(h2, "discordToZellous"), zellousToDiscord: radioSide(h2, "zellousToDiscord") };
  await publishRadio(meta, stranger, { on: false, url: "http://127.0.0.1:9/evil.mp3", volume: 1 });
  await sleep(4000);
  const h3 = await health();
  result.nonAdminAccepted = h3.radio.config?.on !== true || h3.radio.config?.volume !== 0.5 || h3.radio.config?.signer !== ownerPub || h3.radio.state !== "playing";
  result.afterNonAdmin = { discordToZellous: radioSide(h3, "discordToZellous"), zellousToDiscord: radioSide(h3, "zellousToDiscord") };
  const publishedOffAt = Date.now();
  await publishRadio(meta, owner, { on: false, url: meta.streamUrl, volume: 0.5 });
  let acceptedAt = null;
  let goneAt = null;
  const end = Date.now() + 15000;
  while (Date.now() < end && goneAt === null) {
    const h = await health();
    if (h && acceptedAt === null && h.radio.config?.on === false) acceptedAt = Date.now();
    if (h && acceptedAt !== null && !radioSide(h, "discordToZellous") && !radioSide(h, "zellousToDiscord")) goneAt = Date.now();
    await sleep(40);
  }
  result.offMs = goneAt !== null && acceptedAt !== null ? goneAt - acceptedAt : null;
  result.offEndToEndMs = goneAt === null ? null : goneAt - publishedOffAt;
  const h4 = await health();
  result.sourcesAfterOff = (radioSide(h4, "discordToZellous") ? 1 : 0) + (radioSide(h4, "zellousToDiscord") ? 1 : 0);
  const restartsBefore = (await health()).radio.restarts;
  await publishRadio(meta, owner, { on: true, url: "http://127.0.0.1:9/unreachable.mp3", volume: 1 });
  const failed = await untilTrue(async () => (await health())?.radio.state === "failed", 90000, 500);
  const h5 = await health();
  const restarts = h5.radio.restarts - restartsBefore;
  await sleep(3000);
  result.failure = { state: h5.radio.state, reached: Boolean(failed), features: h5.degradedFeatures, restarts, restartsLater: (await health()).radio.restarts - restartsBefore, metric: await metric("zdb_radio_stream_failed"), lastError: h5.radio.lastError };
  await publishRadio(meta, owner, { on: false, url: "", volume: 0.5 });
  return result;
}

function summary(result) {
  return { problems: judge(result), full: result.full, half: result.half, offMs: result.offMs, offEndToEndMs: result.offEndToEndMs, failure: result.failure };
}

async function peerWatch(minutes) {
  const meta = info();
  const adminShort = meta.adminPubkey.slice(0, 8);
  const timeline = [];
  let last = "";
  const end = Date.now() + minutes * 60000;
  while (Date.now() < end) {
    const h = await health();
    if (h) {
      const row = { state: h.radio.state, on: h.radio.config?.on ?? null, volume: h.radio.config?.volume ?? null, signer: h.radio.config?.signer ?? null, host: h.radio.config?.urlHost ?? null, d: radioSide(h, "discordToZellous"), z: radioSide(h, "zellousToDiscord") };
      const key = [row.state, row.on, row.volume, row.signer].join("|");
      if (key !== last) { last = key; timeline.push({ at: Date.now(), ...row }); console.log("PEER_EVENT " + JSON.stringify(timeline[timeline.length - 1])); }
    }
    await sleep(200);
  }
  const adminRows = timeline.filter((row) => row.signer === adminShort);
  console.log("RADIO_PROBE_PEER " + JSON.stringify({ adminSeen: adminRows.length > 0, playedByAdmin: adminRows.some((row) => row.state === "playing" && row.d && row.d.rms > 1500 && row.z && row.z.rms > 1500) }));
}

function selfTest() {
  const side = { rms: 5000, hz: 523, audible: 100, ago: 20 };
  const half = { rms: 2500, hz: 523, audible: 100, ago: 20 };
  const good = { full: { discordToZellous: side, zellousToDiscord: side }, half: { discordToZellous: half, zellousToDiscord: half }, afterNonAdmin: { discordToZellous: half, zellousToDiscord: half }, nonAdminAccepted: false, offMs: 300, sourcesAfterOff: 0, failure: { state: "failed", features: ["radio-stream-failed"], metric: 1, restarts: 5, restartsLater: 5 } };
  assert.deepEqual(judge(good), []);
  const cases = [
    [{ ...good, full: { ...good.full, zellousToDiscord: null } }, "no energy on one side"],
    [{ ...good, full: { ...good.full, discordToZellous: { rms: 5000, hz: 900, audible: 9, ago: 20 } } }, "wrong frequency"],
    [{ ...good, half: { discordToZellous: side, zellousToDiscord: half } }, "volume not scaled"],
    [{ ...good, afterNonAdmin: { discordToZellous: { ...half, rms: 0 }, zellousToDiscord: half } }, "non-admin changed audio"],
    [{ ...good, nonAdminAccepted: true }, "non-admin accepted"],
    [{ ...good, full: { ...good.full, discordToZellous: { ...side, ago: 5000 } } }, "stale level judged as playing"],
    [{ ...good, afterNonAdmin: { ...good.afterNonAdmin, zellousToDiscord: { ...half, ago: 4000 } } }, "stale level after non-admin"],
    [{ ...good, offMs: 3500 }, "slow off"],
    [{ ...good, offMs: null }, "never off"],
    [{ ...good, sourcesAfterOff: 1 }, "source left"],
    [{ ...good, failure: { ...good.failure, state: "backoff" } }, "never failed"],
    [{ ...good, failure: { ...good.failure, features: [] } }, "silent in health"],
    [{ ...good, failure: { ...good.failure, metric: 0 } }, "silent in metrics"],
    [{ ...good, failure: { ...good.failure, restarts: 30, restartsLater: 31 } }, "unbounded"]
  ];
  for (const [measured, label] of cases) assert.ok(judge(measured).length > 0, label + " was not caught");
  console.log("RADIO_PROBE_SELF_TEST_OK " + cases.length);
}

const command = process.argv[2];
if (command === "--self-test") selfTest();
else if (command === "up") await up();
else if (command === "stream-server") await streamServer();
else if (command === "add-admin") await addAdmin(process.argv[3]);
else if (command === "witness") {
  const result = await witness();
  const report = summary(result);
  console.log("RADIO_PROBE_WITNESS " + JSON.stringify(report));
  assert.deepEqual(report.problems, [], "radio probe witness failed: " + report.problems.join("; "));
  console.log("RADIO_PROBE_WITNESS_OK");
} else if (command === "peer-watch") await peerWatch(Number(process.argv[3] ?? 5));
else if (command === "down") await down();
else if (command === "clean") { rmSync(ROOT, { recursive: true, force: true }); console.log("RADIO_PROBE_CLEANED"); }
else { console.log("usage: radio-probe.mjs up | witness | peer-watch <minutes> | add-admin <hex> | down | clean | --self-test"); process.exit(2); }
