import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpusScript from "opusscript";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { Logger } from "../dist/logger.js";
import { EnergyMeter } from "../dist/voice/energy.js";
import { ZellousVoiceBridge } from "../dist/voice/zellous.js";
import { tolerate } from "./lib/env.mjs";

const toneHz = 600;
const joinMs = 22000;
const toneMs = 8000;
const totalMs = 48000;
const sleep = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };

async function child(role, channel) {
  const base = loadConfigFromEnvFile();
  const config = { ...base, bridgeStateDir: mkdtempSync(join(process.env.HRC_ROOT ?? tmpdir(), "hrc-" + role + "-")), voiceStableHub: role === "H", voiceKeepalive: false, voiceDiag: false, voiceBridgeOffererPrefix: role === "H" ? base.voiceBridgeOffererPrefix : "" };
  const serverId = resolveServerId(config, ownerHex(base));
  const meters = new Map();
  const decoders = new Map();
  const bridge = new ZellousVoiceBridge(config, serverId, new Logger("error"), function(peer, opus) {
    const key = peer.slice(0, 8);
    if (!meters.has(key)) { meters.set(key, new EnergyMeter(toneHz)); decoders.set(key, new OpusScript(48000, 2, OpusScript.Application.AUDIO)); }
    tolerate(function() { meters.get(key).observe(decoders.get(key).decode(opus)); });
  });
  await bridge.join(channel);
  const started = Date.now();
  if (role === "A") {
    await sleep(joinMs);
    const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
    let phase = 0;
    const end = Date.now() + toneMs;
    while (Date.now() < end) {
      const pcm = Buffer.alloc(960 * 4);
      for (let sample = 0; sample < 960; sample += 1) { const value = Math.round(9000 * Math.sin(phase)); phase += (2 * Math.PI * toneHz) / 48000; pcm.writeInt16LE(value, sample * 4); pcm.writeInt16LE(value, sample * 4 + 2); }
      bridge.writeOpus(Buffer.from(encoder.encode(pcm, 960)));
      await sleep(20);
    }
  }
  await sleep(Math.max(0, totalMs - (Date.now() - started)));
  const state = bridge.state();
  const heard = {};
  for (const [key, meter] of meters) heard[key] = meter.snapshot();
  console.log("HRC_RESULT " + JSON.stringify({ role, pubkey: state.pubkey.slice(0, 8), hub: state.hub, hubIsBridge: state.hubIsBridge, peers: state.peers, media: state.media, heard }));
  process.exit(0);
}

async function parent() {
  const channel = "zdbridge-hub-relay-check-" + String(Date.now());
  const results = {};
  const root = mkdtempSync(join(process.env.HRC_ROOT ?? tmpdir(), "hrc-root-"));
  await Promise.all(["H", "A", "B"].map(function(role) {
    return new Promise(function(resolve) {
      const proc = spawn(process.execPath, [new URL(import.meta.url).pathname, "--role=" + role, "--channel=" + channel], { env: { ...process.env, HRC_ROOT: root }, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      proc.stdout.on("data", function(chunk) { text += chunk; });
      proc.stderr.on("data", function(chunk) { text += chunk; });
      proc.on("close", function() { const line = text.split("\n").find(function(item) { return item.startsWith("HRC_RESULT "); }); results[role] = line ? JSON.parse(line.slice(11)) : { error: text.slice(-300) }; resolve(); });
    });
  }));
  const { H, A, B } = results;
  assert.ok(H.pubkey && A.pubkey && B.pubkey, "a participant failed: " + JSON.stringify({ H: H.error, A: A.error, B: B.error }));
  assert.equal(H.hubIsBridge, true, "the stableRelay participant was not elected hub");
  assert.equal(A.hub, H.pubkey, "participant A follows a different hub");
  assert.equal(B.hub, H.pubkey, "participant B follows a different hub");
  const relayed = B.heard[A.pubkey];
  assert.ok(relayed, "B never received A through the hub: " + JSON.stringify(B.heard));
  assert.ok(relayed.audible >= 50, "B heard too few audible frames of A: " + String(relayed.audible));
  assert.ok(relayed.probeRatio >= 0.5, "B heard A without the " + String(toneHz) + " Hz tone: " + String(relayed.probeRatio));
  console.log("HUB_RELAY_CHECK_PASS hub=" + H.pubkey + " relayedFrames=" + String(relayed.packets) + " audible=" + String(relayed.audible) + " probeRatio=" + String(relayed.probeRatio) + " dominantHz=" + String(relayed.dominantHz));
  process.exit(0);
}

const role = process.argv.find(function(arg) { return arg.startsWith("--role="); })?.slice(7);
const channel = process.argv.find(function(arg) { return arg.startsWith("--channel="); })?.slice(10);
if (role) await child(role, channel);
else await parent();
