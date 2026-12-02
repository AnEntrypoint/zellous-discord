import { mkdtempSync } from "node:fs";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

globalThis.WebSocket = WebSocket;
const { startRig } = await import("./lib/av-rig.mjs");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ZellousVoiceBridge } = await import("../dist/voice/zellous.js");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const root = new URL("..", import.meta.url).pathname;
const rig = await startRig(root);
const base = loadConfigFromEnvFile();
const serverId = getPublicKey(generateSecretKey()) + ":z2d";
const relays = base.nostrRelays;
const debug = Boolean(globalThis.process?.env?.Z2D_DEBUG);
const config = { ...base, bridgeStateDir: mkdtempSync(rig.work + "/state-"), voiceStableHub: true, voiceKeepalive: true, voiceDiag: debug };
const started = Date.now();
const note = (message, meta) => { if (debug && /track|rebuilt/.test(String(message))) console.log("Z2D_BRIDGE " + (Date.now() - started) + " " + JSON.stringify(meta)); };
const quiet = { info: note, warn: note, debug() {}, error: note, child() { return quiet; } };
let packets = 0;
let bridge = new ZellousVoiceBridge(config, serverId, quiet, () => { packets += 1; });
const results = [];
try {
  await bridge.join("z2d");
  await sleep(4000);
  const key = randomBytes(32).toString("hex");
  const rejoin = "rig.join(" + [relays, serverId, "z2d", "probe", key].map((value) => JSON.stringify(value)).join(",") + ")";
  let page = null;
  const rounds = Number(process.env.Z2D_ROUNDS ?? 6);
  const rebuilds = () => bridge.forwardingSamples().find((sample) => sample.name === "voice.dead_peer_rebuilds")?.value ?? 0;
  for (let round = 0; round < rounds; round += 1) {
    const mode = round === 0 ? "first" : ["leave-rejoin", "reload", "bridge-restart"][round % 3];
    if (mode === "first" || mode === "reload") { if (page) await page.close(); page = await rig.openPage(); }
    else if (mode === "leave-rejoin") { await page.evaluate("rig.voice.disconnect().then(() => 1)"); await sleep(1000); }
    else { await bridge.close(); bridge = new ZellousVoiceBridge(config, serverId, quiet, () => { packets += 1; }); await bridge.join("z2d"); }
    const before = packets;
    const from = Date.now();
    const seen = [];
    const trace = (event) => seen.push([Date.now() - from, event.detail.k, event.detail.type ?? event.detail.state ?? event.detail.why ?? event.detail.err ?? ""]);
    if (debug) bridge.ww.voice.addEventListener("dbg", trace);
    if (debug && !bridge.ww.voice.traced) { const voice = bridge.ww.voice; voice.traced = true; const handle = voice._onPresence.bind(voice); voice._onPresence = (event) => { const data = JSON.parse(event.content); if (event.pubkey !== voice.auth.pubkey) console.log("Z2D_PRESENCE " + (Date.now() - started) + " " + data.action + " ts=" + (data.ts - started) + " prev=" + ((voice.sfu.seen.get(event.pubkey)?.ts ?? 0) - started) + " created=" + (event.created_at - Math.floor(started / 1000)) + " peers=" + voice.peers.size); handle(event); }; voice._subscribePresence?.(); }
    console.log("Z2D_JOIN " + (Date.now() - started) + " round " + round + " " + mode);
    if (mode !== "bridge-restart") await page.evaluate(rejoin);
    if (debug) await page.evaluate("rig.log = []; rig.voice.addEventListener('dbg', (e) => rig.log.push([Date.now(), e.detail.k, e.detail.peer, e.detail.type || e.detail.state || e.detail.why || e.detail.err || ''])); 1");
    let firstMs = null;
    while (Date.now() - from < Number(globalThis.process?.env?.Z2D_WAIT_MS ?? 45000)) { if (packets - before >= 50) { firstMs = Date.now() - from; break; } await sleep(250); }
    const at = packets;
    await sleep(3000);
    const result = { round, mode, audioMs: firstMs, packetsPerSecond: Math.round((packets - at) / 3), state: await page.evaluate("rig.state()").then((s) => s.peers.map((p) => p[1]).join(",")) };
    results.push(result);
    console.log("Z2D_ROUND " + JSON.stringify(result));
    if (debug) bridge.ww.voice.removeEventListener("dbg", trace);
    if (debug && mode === "reload") console.log("Z2D_HUBSIDE " + JSON.stringify(seen.slice(0, 80)));
    if (debug && mode === "reload") console.log("Z2D_PAGE " + JSON.stringify(await page.evaluate("rig.log.slice(0, 60).map((l) => [l[0] - " + from + ", ...l.slice(1)])")));
  }
  const before = rebuilds();
  await page.evaluate("rig.voice.setMuted(true); 1");
  await sleep(25000);
  const muted = rebuilds() - before;
  console.log("Z2D_MUTED rebuilds=" + muted);
  if (muted !== 0) results.push({ round: "muted", mode: "muted", audioMs: null, packetsPerSecond: 0 });
} finally {
  await bridge.close();
  await rig.close();
}
const failed = results.filter((result) => result.audioMs === null || result.packetsPerSecond < 10);
console.log(failed.length === 0 && results.length > 0 ? "Z2D_PROBE_PASS throwaway server on the live relays, rounds=" + results.length : "Z2D_PROBE_FAIL rounds without audio: " + failed.map((result) => result.round + ":" + result.mode).join(" "));
globalThis.process?.exit?.(failed.length === 0 && results.length > 0 ? 0 : 1);
