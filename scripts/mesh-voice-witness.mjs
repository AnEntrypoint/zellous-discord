import assert from "node:assert/strict";

export function judgeMesh(r) {
  assert.ok(r.direct.path === "direct" && r.direct.toPeer >= 100 && r.direct.toBridge >= 100, "direct voice did not cross both ways");
  assert.ok(r.restart.samePeer && r.restart.renegotiated && r.restart.toPeer >= 100 && r.restart.toBridge >= 100, "an ICE restart asked by a peer replaced the connection instead of renegotiating it");
  assert.ok(r.video.connected && r.video.toBridge >= 100, "a peer camera disturbed the bridge");
  assert.ok(r.deafened.toPeer === 0 && r.deafened.toBridge >= 100, "a server-deafened listener still got audio from the bridge");
  assert.ok(r.forwarded.path === "forwarded" && r.forwarded.via === r.forwarded.carrier && r.forwarded.back === "forwarded", "the blocked pair did not go through the third participant");
  assert.ok(r.forwarded.toPeer >= 100 && r.forwarded.toBridge >= 100 && r.forwarded.framesSent > 0 && r.forwarded.framesReceived > 0, "forwarded voice did not cross both ways");
  assert.ok(r.forwarded.repeated === 0 && r.direct.repeated === 0, "voice reached the bridge twice");
  assert.ok(r.forwardedDeaf.toPeer === 0 && r.forwardedDeaf.toBridge >= 100, "a server-deafened forwarded listener still got audio from the bridge");
  assert.ok(r.forwardedVideo.refused > 0 && r.forwardedVideo.toBridge >= 100, "forwarded video was not refused cleanly");
  assert.ok(r.alone.path === "none" && r.alone.channel === "fwd", "the bridge did not survive its forwarder leaving");
  assert.deepEqual(r.crashes, [], "something threw outside a handler");
}

if (process.argv.includes("--self-test")) {
  const good = { direct: { path: "direct", toPeer: 200, toBridge: 200, repeated: 0 }, restart: { samePeer: true, renegotiated: true, toPeer: 200, toBridge: 200 }, video: { connected: true, toBridge: 200 }, deafened: { toPeer: 0, toBridge: 200 }, forwarded: { path: "forwarded", via: "c", carrier: "c", back: "forwarded", toPeer: 200, toBridge: 200, framesSent: 1, framesReceived: 1, repeated: 0 }, forwardedDeaf: { toPeer: 0, toBridge: 200 }, forwardedVideo: { refused: 1, toBridge: 200 }, alone: { path: "none", channel: "fwd" }, crashes: [] };
  judgeMesh(good);
  const bad = [{ restart: { ...good.restart, samePeer: false } }, { direct: { path: "direct", toPeer: 0, toBridge: 200, repeated: 0 } }, { deafened: { toPeer: 3, toBridge: 200 } }, { forwarded: { ...good.forwarded, path: "turn" } }, { forwarded: { ...good.forwarded, toBridge: 0 } }, { forwarded: { ...good.forwarded, repeated: 4 } }, { forwardedDeaf: { toPeer: 9, toBridge: 200 } }, { crashes: ["x"] }];
  for (const item of bad) assert.throws(() => judgeMesh({ ...good, ...item }), JSON.stringify(item));
  console.log("MESH_VOICE_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
  process.exit(0);
}

process.env.ZDBRIDGE_PROBE = "1";
process.env.RELAY_PUBLISH_GATE = "off";
const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
const { join, resolve } = await import("node:path");
const { pathToFileURL } = await import("node:url");
const { WebSocketServer } = await import("ws");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { loadConfig } = await import("../dist/config.js");
const { createNodeWireweave } = await import("../dist/wireweave-node.js");
const { ZellousVoiceBridge, voiceBridgePubkey } = await import("../dist/voice/zellous.js");
const { byteChannel, forwardCodec } = await import("../dist/voice/forward-codec.js");
const { RtpHeader, RtpPacket, MediaStreamTrack } = await import("werift");
const { default: OpusScript } = await import("opusscript");
const { EphemeralRelay } = await import(pathToFileURL(resolve("node_modules/wireweave/src/ephemeral-relay.js")).href);

const WINDOW_MS = 5000;
const crashes = [];
process.on("uncaughtException", (error) => { crashes.push(String(error?.stack ?? error).slice(0, 400)); });
process.on("unhandledRejection", (error) => { crashes.push(String(error?.stack ?? error).slice(0, 400)); });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (what, check, ms = 120000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await sleep(250);
  }
};

const relay = new EphemeralRelay({ WebSocketServer });
await until("the relay", () => Boolean(relay.port), 5000);
mkdirSync(resolve(".scratch"), { recursive: true });
const work = mkdtempSync(resolve(".scratch/mesh-voice-"));
const quiet = { info: () => undefined, warn: (message, detail) => console.log("BRIDGE_WARN " + message + " " + JSON.stringify(detail ?? {})), error: (message, detail) => console.log("BRIDGE_ERROR " + message + " " + JSON.stringify(detail ?? {})), child: () => quiet };
const config = (name) => ({ ...loadConfig({ DISCORD_TOKEN: "witness-without-discord", BRIDGE_STATE_DIR: join(work, name) }), nostrRelays: [relay.url], voiceKeepalive: false });

function tone(hz) {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  let phase = 0;
  return () => {
    const pcm = Buffer.alloc(3840);
    for (let at = 0; at < 960; at += 1) {
      const value = Math.round(6000 * Math.sin(phase) + 1200 * (Math.random() - 0.5));
      phase += 2 * Math.PI * hz / 48000;
      pcm.writeInt16LE(value, at * 4);
      pcm.writeInt16LE(value, at * 4 + 2);
    }
    return encoder.encode(pcm, 960);
  };
}

async function start(serverId, channel, blockedPair) {
  const sentByBridge = new Set();
  const sentByPeer = new Set();
  const heard = { bridge: [], peer: [] };
  const bridge = new ZellousVoiceBridge(config(channel + "-bridge"), serverId, quiet, (_peer, opus) => { const key = opus.toString("base64"); if (sentByPeer.has(key)) heard.bridge.push(key); });
  const bridgeConfig = config(channel + "-bridge");
  const bridgeKey = voiceBridgePubkey(bridgeConfig);
  const peers = [];
  const participant = async (name) => {
    const secretKey = generateSecretKey();
    const ww = createNodeWireweave(config(channel + "-" + name), { secretKey, relays: [relay.url] });
    const tracks = new Map();
    const subscribed = new WeakSet();
    const voice = ww.ensureVoice({ serverId, displayName: name, onVideoTrack: null, onAudioTrack: ({ peerPubkey, track }) => {
      tracks.set(peerPubkey, track);
      if (subscribed.has(track)) return;
      subscribed.add(track);
      track.onReceiveRtp.subscribe((packet) => {
        if (name !== "peer" || peerPubkey !== bridgeKey || tracks.get(peerPubkey) !== track) return;
        const key = Buffer.from(packet.payload).toString("base64");
        if (sentByBridge.has(key)) heard.peer.push(key);
      });
    } });
    voice.setPttMode(false);
    voice.createPeerConnection = (configuration) => {
      const pc = new globalThis.RTCPeerConnection({ ...configuration, iceCandidatePoolSize: 0 });
      const make = pc.createDataChannel.bind(pc);
      pc.createDataChannel = (label, options) => byteChannel(make(label, options));
      return pc;
    };
    voice.setCarryCodec(forwardCodec);
    const made = { name, ww, voice, key: getPublicKey(secretKey) };
    peers.push(made);
    return made;
  };
  const block = (voice, other) => {
    const routes = voice.links.routes;
    const admits = routes.admits.bind(routes);
    const description = routes.description.bind(routes);
    routes.admits = (pk, candidate) => pk !== other && admits(pk, candidate);
    routes.description = (pk, desc) => {
      const allowed = description(pk, desc);
      return pk === other && allowed?.sdp ? { type: allowed.type, sdp: allowed.sdp.split("\r\n").filter((line) => !line.startsWith("a=candidate:")).join("\r\n") } : allowed;
    };
  };
  const peer = await participant("peer");
  const carrier = blockedPair ? await participant("carrier") : null;
  if (blockedPair) {
    block(bridge.session(), peer.key);
    block(peer.voice, bridgeKey);
  }
  await bridge.join(channel);
  if (carrier) await carrier.voice.connect(channel, { displayName: "carrier" });
  await peer.voice.connect(channel, { displayName: "peer" });
  const bridgeTone = tone(440);
  const peerTone = tone(880);
  const header = { sequence: 0, timestamp: 0 };
  const feed = setInterval(() => {
    const mine = bridgeTone();
    sentByBridge.add(mine.toString("base64"));
    bridge.writeOpus(mine);
    const theirs = peerTone();
    sentByPeer.add(theirs.toString("base64"));
    header.sequence = (header.sequence + 1) & 0xffff;
    header.timestamp = (header.timestamp + 960) >>> 0;
    peer.voice.localStream?.getAudioTracks()[0]?.writeRtp(new RtpPacket(new RtpHeader({ version: 2, payloadType: 111, sequenceNumber: header.sequence, timestamp: header.timestamp, ssrc: 4242 }), theirs));
  }, 20);
  const measure = async () => {
    heard.bridge.length = 0;
    heard.peer.length = 0;
    await sleep(WINDOW_MS);
    return { toPeer: heard.peer.length, toBridge: heard.bridge.length, repeated: heard.bridge.length - new Set(heard.bridge).size };
  };
  const stop = async () => {
    clearInterval(feed);
    await bridge.close();
    for (const item of peers) { await item.voice.disconnect(); item.ww.pool.disconnect(); }
  };
  return { bridge, bridgeKey, peer, carrier, measure, stop };
}

const owner = generateSecretKey();
const serverId = getPublicKey(owner) + ":mesh";
let stamp = Math.floor(Date.now() / 1000);
async function deafen(voice, target, deaf) {
  const { SimplePool } = await import("nostr-tools");
  const { useWebSocketImplementation } = await import("nostr-tools/pool");
  const { default: WebSocket } = await import("ws");
  useWebSocketImplementation(WebSocket);
  const pool = new SimplePool();
  stamp = Math.max(Math.floor(Date.now() / 1000), stamp + 1);
  const event = finalizeEvent({ kind: 30078, created_at: stamp, tags: [["d", "zellous-vmod:" + serverId + ":" + target], ["s", serverId]], content: JSON.stringify({ action: "vmod", pubkey: target, mute: false, deaf }) }, owner);
  await Promise.any(pool.publish([relay.url], event));
  pool.destroy();
  await sleep(3000);
}

const result = { crashes };
const note = (name, value) => { result[name] = value; console.log("MESH_STEP " + name + " " + JSON.stringify(value)); };
let rig = null;
try {
  rig = await start(serverId, "direct", false);
  const pathTo = () => rig.bridge.state().peers.find((item) => rig.peer.key.startsWith(item.pubkey));
  await until("a direct connection", () => pathTo()?.connection === "connected" && pathTo()?.path === "direct");
  await sleep(3000);
  note("direct", { path: pathTo().path, ...(await rig.measure()) });
  const peerPc = () => rig.peer.voice.peers.get(rig.bridgeKey)?.pc;
  const before = { pc: peerPc(), ufrag: /a=ice-ufrag:(\S+)/.exec(peerPc().remoteDescription.sdp)[1] };
  rig.peer.voice.networkChanged();
  rig.peer.voice.networkChanged();
  await sleep(8000);
  note("restart", { samePeer: peerPc() === before.pc, renegotiated: /a=ice-ufrag:(\S+)/.exec(peerPc()?.remoteDescription?.sdp ?? "")?.[1] !== before.ufrag, ...(await rig.measure()) });
  rig.peer.voice.cameraStream = new MediaStream([new MediaStreamTrack({ kind: "video" })]);
  rig.peer.voice._sendVideoState(rig.bridgeKey);
  await sleep(3000);
  note("video", { connected: pathTo()?.connection === "connected", ...(await rig.measure()) });
  await deafen(rig.peer.voice, rig.peer.key, true);
  note("deafened", await rig.measure());
  await deafen(rig.peer.voice, rig.peer.key, false);
  await rig.stop();

  rig = await start(serverId, "fwd", true);
  const pair = () => rig.bridge.state().peers.find((item) => rig.peer.key.startsWith(item.pubkey));
  await until("a forwarded path", () => pair()?.path === "forwarded" && rig.peer.voice.peerPath(rig.bridgeKey).path === "forwarded");
  await sleep(5000);
  const window = await rig.measure();
  const forwarding = rig.bridge.forwardStatus();
  note("forwarded", { path: pair().path, via: pair().via, carrier: rig.carrier.key.slice(0, 8), back: rig.peer.voice.peerPath(rig.bridgeKey).path, connection: pair().connection, ...window, framesSent: forwarding.sent, framesReceived: forwarding.received });
  await deafen(rig.peer.voice, rig.peer.key, true);
  note("forwardedDeaf", await rig.measure());
  await deafen(rig.peer.voice, rig.peer.key, false);
  const video = new MediaStreamTrack({ kind: "video" });
  rig.peer.voice.cameraStream = new MediaStream([video]);
  let pictures = null;
  rig.peer.voice.videoForward.useCodec({ encode: (track, send) => { let at = 0; pictures = setInterval(() => send(new Uint8Array(3000), true, at += 66000), 66); return { track, keyframe: () => undefined, stop: () => clearInterval(pictures) }; }, decode: () => ({ push: () => undefined, stop: () => undefined }) });
  await sleep(3000);
  const sending = await rig.measure();
  note("forwardedVideo", { ...sending, refused: rig.bridge.ww.voice.videoForward.status().refused });
  clearInterval(pictures);
  await rig.carrier.voice.disconnect();
  await until("the pair to lose its path", () => pair()?.path !== "forwarded");
  note("alone", { path: pair()?.path ?? "none", channel: rig.bridge.state().channel });
  await rig.stop();
  rig = null;
  judgeMesh(result);
  console.log("MESH_VOICE_WITNESS_PASS");
} catch (error) {
  console.log("MESH_VOICE_WITNESS_FAIL " + String(error?.stack ?? error).slice(0, 800));
  process.exitCode = 1;
} finally {
  if (rig) await rig.stop().catch(() => undefined);
  relay.wss.close();
  rmSync(work, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
