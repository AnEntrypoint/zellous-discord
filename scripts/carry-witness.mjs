import assert from "node:assert/strict";

function judge(result) {
  assert.ok(result.blocked.direct !== "connected", "the blocked pair built a direct connection, so nothing was proven");
  assert.ok(result.bridge.links >= 1 && result.bridge.sent > 100 && result.bridge.received > 100, "no carried frames crossed the bridge end in both directions");
  assert.ok(result.blocked.received > 100 && result.blocked.hz >= 960 && result.blocked.hz <= 1040, "the person with no path did not hear the bridge's tone");
  assert.ok(result.bridge.heardRms > 200, "the bridge heard nothing audible from the person with no path");
  assert.ok(result.carrier.forwarded > 200 && result.carrier.refused === 0, "the third person did not carry the pair cleanly");
  assert.ok(result.carrier.hearsBlocked, "the bridge did not forward the carried voice to the rest of the room");
}

if (process.argv.includes("--self-test")) {
  const good = { blocked: { direct: "connecting", received: 500, hz: 1000 }, bridge: { links: 1, sent: 500, received: 500, heardRms: 3000 }, carrier: { forwarded: 900, refused: 0, hearsBlocked: true } };
  judge(good);
  for (const bad of [{ blocked: { ...good.blocked, direct: "connected" } }, { blocked: { ...good.blocked, received: 0 } }, { blocked: { ...good.blocked, hz: 440 } }, { bridge: { ...good.bridge, links: 0 } }, { bridge: { ...good.bridge, heardRms: 0 } }, { carrier: { ...good.carrier, forwarded: 0 } }, { carrier: { ...good.carrier, refused: 3 } }, { carrier: { ...good.carrier, hearsBlocked: false } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("CARRY_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

process.env.ZDBRIDGE_PROBE = "1";
process.env.RELAY_PUBLISH_GATE = "off";
const { mkdtempSync } = await import("node:fs");
const { resolve } = await import("node:path");
const { randomBytes } = await import("node:crypto");
const { generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ZellousVoiceBridge } = await import("../dist/voice/zellous.js");
const { startRig } = await import("./lib/av-rig.mjs");
const { default: OpusScript } = await import("opusscript");

const PAGE = `import * as NostrTools from "nostr-tools";
import * as XState from "xstate";
import { createWireweave } from "wireweave";
window.rig = {
  async join(relay, serverId, channel, name, key, blocked) {
    const ww = createWireweave({ nostrTools: NostrTools, xstate: XState, relays: [relay], storage: localStorage });
    ww.auth.importKey(key);
    ww.pool.autoRotate = false;
    ww.pool.connect();
    const voice = ww.ensureVoice({ serverId, displayName: name, onAudioTrack: () => {}, onVideoTrack: () => {} });
    this.voice = voice;
    voice.setPttMode(false);
    voice.setCarry(true);
    if (blocked) {
      const nowhere = (text) => String(text || "").replace(/(candidate:\\S+ \\d+ \\S+ \\d+ )\\S+/g, (all, head) => head + "192.0.2.1");
      const bare = (data) => (data && data.sdp ? { type: data.type, sdp: nowhere(data.sdp) } : Array.isArray(data) ? data.map((item) => ({ ...item, candidate: nowhere(item.candidate) })) : data);
      const publish = voice._publishSignal.bind(voice);
      voice._publishSignal = (to, type, data, ...rest) => publish(to, type, to === blocked ? bare(data) : data, ...rest);
      voice._reflexiveAddrs = () => [];
      const connect = voice._maybeConnect.bind(voice);
      voice._maybeConnect = (pk, force) => {
        const before = voice.peers.get(pk);
        connect(pk, force);
        const peer = voice.peers.get(pk);
        if (pk !== blocked || !peer || peer === before) return;
        const pc = peer.pc;
        const describe = pc.setRemoteDescription.bind(pc);
        pc.setRemoteDescription = (description) => describe({ type: description.type, sdp: nowhere(description.sdp) });
        const add = pc.addIceCandidate.bind(pc);
        pc.addIceCandidate = (item) => add(item && item.candidate ? { candidate: nowhere(item.candidate), sdpMid: item.sdpMid, sdpMLineIndex: item.sdpMLineIndex } : item);
      };
    }
    await voice.connect(channel, { displayName: name });
    return ww.auth.pubkey;
  },
  async tone(from) {
    const entry = this.voice.relayed.get(from) || this.voice.peers.get(from);
    const stream = entry && entry.remoteStream;
    if (!stream) return 0;
    const context = new AudioContext();
    await context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 8192;
    context.createMediaStreamSource(stream).connect(analyser);
    const bins = new Float32Array(analyser.frequencyBinCount);
    let found = 0;
    for (let round = 0; round < 16 && !found; round += 1) {
      await new Promise((done) => setTimeout(done, 500));
      analyser.getFloatFrequencyData(bins);
      let best = 0;
      for (let at = 1; at < bins.length; at += 1) if (bins[at] > bins[best]) best = at;
      if (bins[best] > -60) found = Math.round(best * context.sampleRate / analyser.fftSize);
    }
    await context.close();
    return found;
  },
  state(other) { const status = this.voice.carry.status(); return { ...status, direct: this.voice.peers.get(other)?.pc?.connectionState || "none", hub: this.voice.sfu.hub, relayed: [...this.voice.relayed.keys()] }; }
};
window.rigReady = true;
`;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const off = process.argv.includes("--off");
const rig = await startRig(resolve("."), PAGE);
let bridge = null;
let tone = null;
try {
  const serverId = getPublicKey(generateSecretKey()) + ":carry";
  const config = { ...loadConfigFromEnvFile(), nostrRelays: [rig.relayUrl], bridgeStateDir: mkdtempSync(rig.work + "/state-"), voiceStableHub: true, voiceKeepalive: true, voiceDiag: false, voiceCarry: !off };
  const quiet = { info: () => undefined, warn: () => undefined, error: (message) => console.log("CARRY_BRIDGE_ERROR " + message), child: () => quiet };
  const decoders = new Map();
  const loud = new Map();
  bridge = new ZellousVoiceBridge(config, serverId, quiet, (peer, opus) => {
    if (!decoders.has(peer)) decoders.set(peer, new OpusScript(48000, 2));
    const pcm = decoders.get(peer).decode(opus);
    let sum = 0;
    for (let at = 0; at + 1 < pcm.length; at += 2) sum += pcm.readInt16LE(at) ** 2;
    loud.set(peer, Math.max(loud.get(peer) ?? 0, Math.round(Math.sqrt(sum / Math.max(1, pcm.length / 2)))));
  });
  await bridge.join("carry");
  const encoder = new OpusScript(48000, 2);
  let sample = 0;
  tone = setInterval(() => {
    const pcm = Buffer.alloc(960 * 4);
    for (let at = 0; at < 960; at += 1) { const value = Math.round(8000 * Math.sin(2 * Math.PI * 1000 * (sample++) / 48000)); pcm.writeInt16LE(value, at * 4); pcm.writeInt16LE(value, at * 4 + 2); }
    bridge.writeOpus(Buffer.from(encoder.encode(pcm, 960)));
  }, 20);
  const bridgeKey = bridge.ww.auth.pubkey;
  const join = async (name, blocked) => { const page = await rig.openPage(); page.key = await page.evaluate("rig.join(" + [rig.relayUrl, serverId, "carry", name, randomBytes(32).toString("hex"), blocked].map((value) => JSON.stringify(value)).join(",") + ")"); return page; };
  const third = await join("C", null);
  await sleep(8000);
  const alone = await join("X", bridgeKey);
  const state = (page, other) => page.evaluate("rig.state(" + JSON.stringify(other) + ")");
  const deadline = Date.now() + (off ? 60000 : 120000);
  while (Date.now() < deadline) {
    if ((bridge.carryState()?.received ?? 0) > 150 && (await state(alone, bridgeKey)).received > 150) break;
    await sleep(2000);
  }
  const blockedState = await state(alone, bridgeKey);
  const thirdState = await state(third, alone.key);
  const mine = bridge.carryState();
  const result = {
    blocked: { direct: blockedState.direct, received: blockedState.received, hz: await alone.evaluate("rig.tone(" + JSON.stringify(bridgeKey) + ")") },
    bridge: { links: mine?.links.length ?? 0, sent: mine?.sent ?? 0, received: mine?.received ?? 0, heardRms: loud.get(alone.key) ?? 0 },
    carrier: { forwarded: thirdState.forwarded, refused: thirdState.refused, hearsBlocked: thirdState.relayed.includes(alone.key) }
  };
  console.log("CARRY_RESULT " + JSON.stringify(result));
  judge(result);
  console.log("CARRY_WITNESS_PASS isolated relay, headless browsers; the bridge was a carried end");
} catch (error) {
  console.error("CARRY_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  if (tone) clearInterval(tone);
  await bridge?.close().catch(() => undefined);
  await rig.close();
}
process.exit(process.exitCode ?? 0);
