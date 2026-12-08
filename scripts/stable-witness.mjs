import assert from "node:assert/strict";

export function judgeStable(result) {
  assert.ok(result.seconds >= 300, "the window was shorter than five minutes");
  assert.equal(result.attempts, 1, "the bridge made " + String(result.attempts) + " connections for one stable client");
  assert.equal(result.iceAddFailures, 0, "a candidate was refused");
  assert.equal(result.rebuilds, 0, "the bridge rebuilt the connection");
  assert.ok(result.stalls === 0 && result.toBridgeBytes > 0 && result.toClientBytes > 0, "media did not flow both ways for the whole window");
  assert.ok(result.heldReleased, "an injected candidate of another negotiation was not held");
}

if (process.argv.includes("--self-test")) {
  const good = { seconds: 300, attempts: 1, iceAddFailures: 0, rebuilds: 0, stalls: 0, toBridgeBytes: 1, toClientBytes: 1, heldReleased: true };
  judgeStable(good);
  for (const bad of [{ seconds: 60 }, { attempts: 2 }, { iceAddFailures: 1 }, { rebuilds: 1 }, { stalls: 1 }, { toClientBytes: 0 }, { heldReleased: false }]) assert.throws(() => judgeStable({ ...good, ...bad }));
  console.log("STABLE_WITNESS_SELF_TEST_PASS cases=8");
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

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const SECONDS = Number(process.env.STABLE_SECONDS ?? 300);
const rig = await startRig(resolve("."));
let bridge = null;
let feeding = null;
try {
  const serverId = getPublicKey(generateSecretKey()) + ":stable";
  const config = { ...loadConfigFromEnvFile(), nostrRelays: [rig.relayUrl], bridgeStateDir: mkdtempSync(rig.work + "/state-"), voiceStableHub: true, voiceKeepalive: true, voiceDiag: false };
  const log = [];
  const quiet = { info: (message, meta) => log.push({ message, meta }), warn: (message, meta) => log.push({ message, meta }), error: (message) => console.log("STABLE_BRIDGE_ERROR " + message), child: () => quiet };
  let toBridgeBytes = 0;
  bridge = new ZellousVoiceBridge(config, serverId, quiet, (_peer, opus) => { toBridgeBytes += opus.length; });
  await bridge.join("stable");
  const encoder = new OpusScript(48000, 2);
  const pcm = Buffer.alloc(960 * 4);
  for (let at = 0; at < 960; at += 1) { const value = Math.round(Math.sin(at * 2 * Math.PI * 440 / 48000) * 8000); pcm.writeInt16LE(value, at * 4); pcm.writeInt16LE(value, at * 4 + 2); }
  feeding = setInterval(() => bridge.writeOpus(Buffer.from(encoder.encode(pcm, 960))), 20);
  const page = await rig.openPage();
  await page.evaluate("rig.join(" + [rig.relayUrl, serverId, "stable", "zdbstable-witness", randomBytes(32).toString("hex")].map((value) => JSON.stringify(value)).join(",") + ")");
  const connected = () => log.some((line) => line.message === "zellous voice connection" && line.meta.outcome === "connected");
  for (let at = 0; at < 120 && !connected(); at += 1) await sleep(500);
  assert.ok(connected(), "the labelled client never connected");
  const connection = [...bridge.ww.voice.peers.values()][0].pc;
  const fragment = /a=ice-ufrag:(\S+)/.exec(connection.remoteDescription.sdp)[1];
  const early = { candidate: "candidate:9 1 udp 1 192.0.2.9 9 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: fragment + "x" };
  await connection.addIceCandidate(early);
  const heldReleased = connection.zdbIce.held >= 1 && bridge.iceCare.candidates.take(fragment + "x").length === 1;
  const startedAt = Date.now();
  const first = await page.evaluate("rig.stats()");
  let previous = { client: first.audioIn, bridge: toBridgeBytes };
  const baseBridge = toBridgeBytes;
  let stalls = 0;
  let last = first;
  while (Date.now() - startedAt < SECONDS * 1000) {
    await sleep(10000);
    last = await page.evaluate("rig.stats()");
    if (last.audioIn <= previous.client || toBridgeBytes <= previous.bridge) stalls += 1;
    previous = { client: last.audioIn, bridge: toBridgeBytes };
  }
  const ends = log.filter((line) => line.message === "zellous voice connection" && line.meta.outcome !== "connected");
  const result = {
    seconds: Math.round((Date.now() - startedAt) / 1000),
    attempts: log.filter((line) => line.message === "zellous voice dbg" && line.meta.k === "connect").length,
    iceAddFailures: log.filter((line) => line.message === "zellous voice dbg" && line.meta.k === "ice-add-fail").length,
    rebuilds: log.filter((line) => line.message === "zellous voice peer rebuilt").length + ends.length,
    stalls,
    toBridgeBytes: toBridgeBytes - baseBridge,
    toClientBytes: last.audioIn - first.audioIn,
    heldReleased
  };
  console.log("STABLE_CONNECTION " + JSON.stringify(log.find((line) => line.message === "zellous voice connection").meta));
  console.log("STABLE_RESULT " + JSON.stringify(result));
  judgeStable(result);
  console.log("STABLE_WITNESS_PASS isolated relay, labelled headless client; nothing reached the live room");
} catch (error) {
  console.error("STABLE_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  if (feeding) clearInterval(feeding);
  await bridge?.close().catch(() => undefined);
  await rig.close();
}
process.exit(process.exitCode ?? 0);
