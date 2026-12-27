import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import WebSocket, { WebSocketServer } from "ws";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const PAGE = `import * as NostrTools from "nostr-tools";
import * as XState from "xstate";
import { createWireweave } from "wireweave";
window.rig = {
  async join(relay, serverId, channel, name, key, loseJoin) {
    const ww = createWireweave({ nostrTools: NostrTools, xstate: XState, relays: [].concat(relay), storage: localStorage });
    ww.auth.importKey(key || Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join(""));
    ww.pool.autoRotate = false;
    ww.pool.connect();
    const voice = ww.ensureVoice({ serverId, displayName: name, onAudioTrack: () => {}, onVideoTrack: () => {} });
    this.voice = voice; this.ww = ww; this.warnings = [];
    voice.addEventListener("media-warning", (event) => this.warnings.push(event.detail.message));
    voice.setPttMode(false);
    if (loseJoin) { const publish = voice._publishPresence.bind(voice); voice._publishPresence = (action) => publish(action === "join" ? "heartbeat" : action); }
    await voice.connect(channel, { displayName: name });
    return ww.auth.pubkey;
  },
  state() { const v = this.voice; return { paths: v.peerPaths().map((item) => item.path), peers: [...v.peers].map(([pk, p]) => [pk, p.pc && p.pc.connectionState]), quality: v.roomQuality(), warnings: this.warnings }; },
  async stats(only) {
    const out = { at: performance.now(), audioOut: 0, audioIn: 0, videoOut: 0, videoIn: 0, audioOutAt: 0, audioInAt: 0, videoOutAt: 0, videoInAt: 0, framesDecoded: 0, width: 0, sentWidth: 0, degradation: "", maxBitrate: null, remoteOpus: "" };
    for (const [pk, peer] of this.voice.peers) {
      if (!peer.pc || (only && pk !== only)) continue;
      const fmtp = /a=fmtp:\\d+ ([^\\r\\n]*minptime[^\\r\\n]*)/.exec(peer.pc.remoteDescription ? peer.pc.remoteDescription.sdp : "");
      if (fmtp) out.remoteOpus = fmtp[1];
      for (const sender of peer.pc.getSenders()) if (sender.track && sender.track.kind === "audio") out.maxBitrate = sender.getParameters().encodings[0]?.maxBitrate ?? null;
      for (const sender of peer.pc.getSenders()) if (sender.track && sender.track.kind === "video") out.degradation = sender.getParameters().degradationPreference || out.degradation;
      for (const item of (await peer.pc.getStats()).values()) {
        if (item.type === "outbound-rtp") { out[item.kind + "Out"] += item.bytesSent; out[item.kind + "OutAt"] = Math.max(out[item.kind + "OutAt"], item.timestamp); if (item.kind === "video") out.sentWidth = Math.max(out.sentWidth, item.frameWidth || 0); }
        if (item.type === "inbound-rtp") { out[item.kind + "In"] += item.bytesReceived; out[item.kind + "InAt"] = Math.max(out[item.kind + "InAt"], item.timestamp); if (item.kind === "video") { out.framesDecoded += item.framesDecoded || 0; if (item.framesPerSecond > 0) out.width = Math.max(out.width, item.frameWidth || 0); } }
      }
    }
    return out;
  }
};
window.rigReady = true;
`;

export async function startRig(root, script = PAGE) {
  const work = mkdtempSync(join(tmpdir(), "zdb-av-"));
  writeFileSync(join(work, "page.js"), script);
  execFileSync(resolve(root, "node_modules/.bin/esbuild"), [join(work, "page.js"), "--bundle", "--format=esm", "--outfile=" + join(work, "bundle.js"), "--log-level=error"], { env: { ...globalThis.process?.env, NODE_PATH: resolve(root, "node_modules") }, cwd: root });
  const http = createServer((request, response) => {
    if (request.url === "/bundle.js") { response.writeHead(200, { "content-type": "text/javascript" }); response.end(readFileSync(join(work, "bundle.js"))); return; }
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<!doctype html><script type="module" src="/bundle.js"></script>');
  });
  await new Promise((done) => http.listen(0, "127.0.0.1", done));
  const { EphemeralRelay } = await import(resolve(root, "node_modules/wireweave/src/ephemeral-relay.js"));
  const relay = new EphemeralRelay({ WebSocketServer });
  await sleep(300);
  const browser = spawn("chromium", ["--no-sandbox", "--remote-debugging-port=0", "--user-data-dir=" + join(work, "profile"), "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--disable-features=WebRtcHideLocalIpsWithMdns", "--mute-audio", "--no-first-run", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], env: { ...globalThis.process.env, TMPDIR: work } });
  const endpoint = await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error("chromium did not start")), 30000);
    let text = "";
    browser.stderr.on("data", (chunk) => { text += String(chunk); const found = /DevTools listening on (ws:\/\/\S+)/.exec(text); if (found) { clearTimeout(timer); done(found[1]); } });
  });
  const socket = new WebSocket(endpoint, { maxPayload: 64 * 1024 * 1024 });
  await new Promise((done, fail) => { socket.on("open", done); socket.on("error", fail); });
  let next = 0;
  const waiting = new Map();
  socket.on("message", (raw) => { const message = JSON.parse(String(raw)); const pending = waiting.get(message.id); if (!pending) return; waiting.delete(message.id); if (message.error) pending.fail(new Error(message.error.message)); else pending.done(message.result); });
  const send = (method, params = {}, sessionId) => new Promise((done, fail) => { next += 1; waiting.set(next, { done, fail }); socket.send(JSON.stringify({ id: next, method, params, sessionId })); });
  const url = "http://127.0.0.1:" + http.address().port + "/";
  async function openPage() {
    const context = (await send("Target.createBrowserContext")).browserContextId;
    const target = (await send("Target.createTarget", { url, browserContextId: context })).targetId;
    const session = (await send("Target.attachToTarget", { targetId: target, flatten: true })).sessionId;
    const evaluate = async (expression) => { const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session); if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text); return result.result.value; };
    for (let attempt = 0; attempt < 100; attempt += 1) { if (await evaluate("window.rigReady === true").catch(() => false)) break; await sleep(200); }
    const close = async () => { await send("Target.disposeBrowserContext", { browserContextId: context }); };
    return { evaluate, close };
  }
  const close = async () => { socket.close(); browser.kill("SIGKILL"); http.close(); relay.wss.close(); await sleep(500); rmSync(work, { recursive: true, force: true, maxRetries: 5 }); };
  return { work, relayUrl: relay.url, relay, openPage, close };
}
