import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, requireOwnerKey, resolveServerId } from "../dist/identity.js";

const SERVERS = ["https://blossom.nostr.build", "https://files.sovbit.host", "https://nostrcheck.me"];
const CLIP_ID = "probe-beep";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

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

function makeClip() {
  const dir = mkdtempSync(join(tmpdir(), "sb-clip-"));
  const path = join(dir, "beep.mp3");
  const run = spawnSync(process.env.RADIO_FFMPEG ?? "ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=44100:duration=0.8", "-af", "volume=3,afade=t=out:st=0.6:d=0.2", "-ac", "1", "-c:a", "libmp3lame", "-b:a", "48k", path]);
  assert.equal(run.status, 0, "ffmpeg could not make the clip: " + run.stderr.toString().slice(0, 200));
  const bytes = readFileSync(path);
  rmSync(dir, { recursive: true, force: true });
  return bytes;
}

async function upload(secret, bytes) {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const errors = [];
  for (const server of SERVERS) {
    const auth = finalizeEvent({ kind: 24242, created_at: Math.floor(Date.now() / 1000), tags: [["t", "upload"], ["x", hash], ["expiration", String(Math.floor(Date.now() / 1000) + 600)]], content: "Upload probe beep" }, secret);
    try {
      const response = await fetch(server + "/upload", { method: "PUT", headers: { Authorization: "Nostr " + Buffer.from(JSON.stringify(auth)).toString("base64"), "Content-Type": "audio/mpeg" }, body: bytes, signal: AbortSignal.timeout(20000) });
      if (!response.ok) { errors.push(server + " " + String(response.status)); continue; }
      const body = await response.json();
      const url = body.url ?? (body.nip94_event?.tags ?? []).find((tag) => tag[0] === "url")?.[1];
      if (typeof url === "string") return { url, hash, server };
      errors.push(server + " no url");
    } catch (error) { errors.push(server + " " + (error instanceof Error ? error.message : String(error)).slice(0, 60)); }
  }
  throw new Error("upload failed: " + errors.join("; "));
}

function context() {
  const config = loadConfigFromEnvFile();
  const secret = requireOwnerKey(config);
  const serverId = resolveServerId(config, ownerHex(config));
  return { config, secret, serverId, base: "http://127.0.0.1:" + String(config.healthPort) };
}

async function put(config, secret, serverId, clips) {
  const event = finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-soundboard:" + serverId]], content: JSON.stringify({ v: 1, clips }) }, secret);
  return publish(config.nostrRelays, event);
}

async function add() {
  if (process.env.LIVE_TONE_OK !== "1") { console.error("SB_LIVE_ADD_REFUSED this would transmit audio into the live bridged room; only run it when the owner has said in the conversation that a tone may play now, then set LIVE_TONE_OK=1"); process.exit(2); }
  const { config, secret, serverId } = context();
  const bytes = makeClip();
  const uploaded = await upload(secret, bytes);
  const check = await fetch(uploaded.url, { signal: AbortSignal.timeout(15000) });
  const fetched = Buffer.from(await check.arrayBuffer());
  assert.equal(createHash("sha256").update(fetched).digest("hex"), uploaded.hash, "the stored blob does not hash to what was uploaded");
  const accepted = await put(config, secret, serverId, [{ id: CLIP_ID, name: "Probe beep", url: uploaded.url, sha256: uploaded.hash, bytes: bytes.length, durMs: 800, volume: 0.6, order: 0, allow: "all" }]);
  const meta = { server: uploaded.server, sha256: uploaded.hash, bytes: bytes.length, relaysAccepted: accepted, at: new Date().toISOString(), owner: getPublicKey(secret).slice(0, 8) };
  console.log("SB_LIVE_CLIP_ADDED " + JSON.stringify(meta));
}

async function remove() {
  const { config, secret, serverId } = context();
  const accepted = await put(config, secret, serverId, []);
  console.log("SB_LIVE_CLIP_REMOVED relaysAccepted=" + String(accepted) + " at " + new Date().toISOString());
}

async function watch(minutes) {
  const { base } = context();
  const end = Date.now() + minutes * 60000;
  let last = "";
  const rows = [];
  while (Date.now() < end) {
    const response = await fetch(base + "/health", { signal: AbortSignal.timeout(2500) }).catch(() => null);
    const h = response ? await response.json() : null;
    if (h) {
      const sb = h.soundboard ?? {};
      const sources = Object.keys(h.voiceAudio?.zellousToDiscord?.perSource ?? {}).filter((id) => id.startsWith("sb-"));
      const row = { humans: h.voiceActivity?.humans, state: h.voiceActivity?.state, plays: sb.plays, refusals: sb.refusals, errors: sb.errors, sbSource: sources.join(",") };
      const key = JSON.stringify(row);
      if (key !== last) { last = key; rows.push({ at: new Date().toISOString(), ...row }); console.log("SB_WATCH " + JSON.stringify(rows[rows.length - 1])); }
    }
    await sleep(500);
  }
  const played = rows.some((row) => row.plays > (rows[0]?.plays ?? 0));
  console.log("SB_WATCH_DONE " + JSON.stringify({ played, rows: rows.length }));
}

const command = process.argv[2];
if (command === "add") await add();
else if (command === "remove") await remove();
else if (command === "watch") await watch(Number(process.argv[3] ?? 10));
else { console.log("usage: sb-live-prepare.mjs add | remove | watch <minutes>"); process.exit(2); }
