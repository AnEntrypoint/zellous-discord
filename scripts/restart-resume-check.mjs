import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpusScript from "opusscript";
import { SimplePool, verifyEvent } from "nostr-tools";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { Logger } from "../dist/logger.js";
import { EnergyMeter } from "../dist/voice/energy.js";
import { ZellousVoiceBridge } from "../dist/voice/zellous.js";
import { zellousVoiceRoomId } from "../dist/voice/presence.js";
import { servicePids, tolerate } from "./lib/env.mjs";

const toneHz = 600;
const maxResumeMs = Number(process.env.RESUME_MAX_MS ?? 8000);
const sleep = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };

export function resumeFrom(samples, killMs, field = "audible") {
  const after = samples.filter(function(sample) { return sample.t >= killMs; });
  for (let index = 0; index < after.length; index += 1) {
    const base = after[index];
    const later = after.find(function(sample) { return sample.t >= base.t + 1000; });
    if (later && later[field] - base[field] >= 25) return base.t - killMs;
  }
  return null;
}

export function judgeSession(session) {
  assert.ok(session.before > 0, "the bridge presence before the restart named no session start");
  assert.ok(session.after > session.before, "the restarted bridge did not name a later session start");
  assert.ok(session.announced.some(function(item) { return item.startsWith("join:"); }), "the restarted bridge join announcement reached no relay");
}

export function gapResume(samples, killMs, field = "packets") {
  const after = samples.filter(function(sample) { return sample.t >= killMs; });
  let stallStart = null;
  for (let index = 0; index < after.length && stallStart === null; index += 1) {
    const base = after[index];
    const later = after.find(function(sample) { return sample.t >= base.t + 1000; });
    if (later && later[field] - base[field] < 5) stallStart = base.t;
  }
  if (stallStart === null) return { stallStartMs: null, resumeMs: null, gapMs: 0, neverStalled: true };
  for (let index = 0; index < after.length; index += 1) {
    const base = after[index];
    if (base.t < stallStart) continue;
    const later = after.find(function(sample) { return sample.t >= base.t + 1000; });
    if (later && later[field] - base[field] >= 25) return { stallStartMs: stallStart - killMs, resumeMs: base.t - killMs, gapMs: base.t - stallStart, neverStalled: false };
  }
  return { stallStartMs: stallStart - killMs, resumeMs: null, gapMs: null, neverStalled: false };
}

export function judgeResume(result, limitMs) {
  assert.ok(result.heardBeforeKill, "the client never heard the bridge before the restart");
  assert.ok(result.resumeMs !== null, "audio never resumed after the restart");
  assert.ok(result.resumeMs <= limitMs, "audio resumed after " + String(result.resumeMs) + " ms, limit " + String(limitMs) + " ms");
}

function runRoot(prefix) {
  const root = mkdtempSync(join(process.env.HRC_ROOT ?? tmpdir(), prefix));
  if (!process.env.HRC_ROOT) process.on("exit", function() { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return root;
}

function selfTest() {
  const flat = [];
  for (let t = 0; t <= 20000; t += 250) flat.push({ t, audible: t < 5000 ? Math.floor(t / 20) : 250 + (t > 9000 ? Math.floor((t - 9000) / 20) : 0) });
  const resume = resumeFrom(flat, 5000);
  assert.ok(resume !== null && resume >= 3500 && resume <= 4500, "resume " + String(resume));
  assert.equal(resumeFrom(flat.slice(0, 20), 5000), null);
  assert.throws(function() { judgeResume({ heardBeforeKill: true, resumeMs: null }, 1000); }, /never resumed/);
  assert.throws(function() { judgeResume({ heardBeforeKill: true, resumeMs: 20000 }, 15000); }, /limit/);
  assert.throws(function() { judgeResume({ heardBeforeKill: false, resumeMs: 100 }, 15000); }, /never heard/);
  judgeResume({ heardBeforeKill: true, resumeMs: 4000 }, 15000);
  const joined = ["join:made+1:seen+2"];
  judgeSession({ before: 1, after: 2, announced: joined });
  assert.throws(function() { judgeSession({ before: 0, after: 2, announced: joined }); });
  assert.throws(function() { judgeSession({ before: 2, after: 2, announced: joined }); });
  assert.throws(function() { judgeSession({ before: 1, after: 2, announced: ["hub:made+1:seen+2"] }); });
  console.log("RESTART_RESUME_SELF_TEST_PASS cases=10");
}

async function child(role, channel, dir, lifeMs) {
  const base = loadConfigFromEnvFile();
  mkdirSync(dir, { recursive: true });
  const config = { ...base, bridgeStateDir: dir, voiceStableHub: role === "H", voiceKeepalive: false, voiceDiag: process.env.RESUME_DIAG === "1", voiceBridgeOffererPrefix: role === "H" ? base.voiceBridgeOffererPrefix : "" };
  const serverId = resolveServerId(config, ownerHex(base));
  const meter = new EnergyMeter(toneHz);
  const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const bridge = new ZellousVoiceBridge(config, serverId, new Logger("error"), function(_peer, opus) { tolerate(function() { meter.observe(decoder.decode(opus)); }); });
  const started = Date.now();
  await bridge.join(channel);
  console.log("HRC_READY " + JSON.stringify({ role, pubkey: bridge.state().pubkey, joinMs: Date.now() - started, at: Date.now() }));
  if (role === "H") {
    const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
    let phase = 0;
    const end = Date.now() + lifeMs;
    while (Date.now() < end) {
      const pcm = Buffer.alloc(960 * 4);
      for (let sample = 0; sample < 960; sample += 1) { const value = Math.round(9000 * Math.sin(phase)); phase += (2 * Math.PI * toneHz) / 48000; pcm.writeInt16LE(value, sample * 4); pcm.writeInt16LE(value, sample * 4 + 2); }
      bridge.writeOpus(Buffer.from(encoder.encode(pcm, 960)));
      await sleep(20);
    }
  } else {
    const end = Date.now() + lifeMs;
    while (Date.now() < end) {
      const snapshot = meter.snapshot();
      const state = bridge.state();
      console.log("CT " + JSON.stringify({ at: Date.now(), packets: snapshot.packets, audible: snapshot.audible, hub: state.hub, peers: state.peers.map(function(peer) { return peer.pubkey + ":" + peer.connection; }) }));
      await sleep(250);
    }
  }
  process.exit(0);
}

function launch(role, channel, dir, lifeMs, sink) {
  const proc = spawn(process.execPath, [new URL(import.meta.url).pathname, "--role=" + role, "--channel=" + channel, "--dir=" + dir, "--life=" + String(lifeMs)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RELAY_BUDGET_FILE: join(dir + "-budget.log") } });
  let buffer = "";
  proc.stdout.on("data", function(chunk) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) sink(line);
  });
  proc.stderr.on("data", function() {});
  return proc;
}

async function runOnce(mode, clientCount) {
  const channel = "zdbridge-restart-resume-" + String(Date.now());
  const root = runRoot("rrc-");
  const hubDir = join(root, "hub");
  let hubPubkey = null;
  const clients = [];
  for (let index = 0; index < clientCount; index += 1) {
    const entry = { samples: [], ready: null, proc: null };
    entry.proc = launch("C", channel, join(root, "client" + String(index)), 110000, function(line) {
      if (line.startsWith("HRC_READY ")) entry.ready = JSON.parse(line.slice(10));
      if (line.startsWith("CT ")) { const value = JSON.parse(line.slice(3)); entry.samples.push({ t: value.at, audible: value.audible, packets: value.packets, hub: value.hub, peers: value.peers }); }
    });
    clients.push(entry);
  }
  const base = loadConfigFromEnvFile();
  const presence = [];
  const observer = new SimplePool();
  const watching = observer.subscribeMany(base.nostrRelays, { kinds: [30078], "#d": ["zellous-voice:" + zellousVoiceRoomId(resolveServerId(base, ownerHex(base)), channel)] }, { onevent: function(event) {
    if (!verifyEvent(event)) return;
    try { const data = JSON.parse(event.content); presence.push({ pubkey: event.pubkey, ahead: event.created_at - Math.floor((Number(data.ts) || 0) / 1000), since: Number(data.since) || 0, action: String(data.action), made: Number(data.ts) || 0, seen: Date.now() }); } catch { return; }
  } });
  const hubOne = launch("H", channel, hubDir, 100000, function(line) { if (line.startsWith("HRC_READY ")) hubPubkey = JSON.parse(line.slice(10)).pubkey; });
  const waitStart = Date.now();
  while (Date.now() - waitStart < 60000) {
    await sleep(500);
    if (clients.every(function(entry) { return (entry.samples.at(-1)?.audible ?? 0) >= 100; })) break;
  }
  const heardBeforeKill = clients.every(function(entry) { return (entry.samples.at(-1)?.audible ?? 0) >= 100; });
  await sleep(3000);
  const killMs = Date.now();
  hubOne.kill(mode === "sigterm" ? "SIGTERM" : "SIGKILL");
  let hubTwoReadyMs = null;
  const hubTwo = launch("H", channel, hubDir, 70000, function(line) { if (line.startsWith("HRC_READY ")) hubTwoReadyMs = JSON.parse(line.slice(10)).at - killMs; });
  const watchStart = Date.now();
  while (Date.now() - watchStart < 60000) {
    await sleep(1000);
    if (clients.every(function(entry) { return resumeFrom(entry.samples, killMs) !== null; })) break;
  }
  const perClient = clients.map(function(entry) {
    const timeline = [];
    let lastKey = "";
    for (const sample of entry.samples.filter(function(item) { return item.t >= killMs - 1000; })) {
      const key = String(sample.hub) + "|" + sample.peers.join(",");
      if (key !== lastKey) { lastKey = key; timeline.push({ afterKillMs: sample.t - killMs, hub: sample.hub, peers: sample.peers }); }
    }
    return { pubkey: entry.ready?.pubkey?.slice(0, 8), isOfferer: Boolean(entry.ready && hubPubkey && entry.ready.pubkey > hubPubkey), resumeMs: resumeFrom(entry.samples, killMs), timeline: timeline.slice(0, 12) };
  });
  for (const entry of clients) entry.proc.kill("SIGKILL");
  hubTwo.kill("SIGKILL");
  watching.close();
  observer.destroy();
  const fromHub = presence.filter(function(item) { return item.pubkey === hubPubkey; });
  const starts = function(items) { return Math.max(0, ...items.map(function(item) { return item.since; })); };
  const announced = fromHub.filter(function(item) { return item.seen >= killMs; }).slice(0, 8).map(function(item) { return item.action + ":made+" + String(item.made - killMs) + ":seen+" + String(item.seen - killMs); });
  const ahead = Math.max(0, ...fromHub.filter(function(item) { return item.seen < killMs; }).map(function(item) { return item.ahead; }));
  const session = { ahead, announced, before: starts(fromHub.filter(function(item) { return item.seen < killMs; })), after: starts(fromHub.filter(function(item) { return item.seen >= killMs; })) };
  const times = perClient.map(function(client) { return client.resumeMs; });
  return { mode, hubPubkey: hubPubkey?.slice(0, 8), heardBeforeKill, hubTwoReadyMs, resumeMs: times.some(function(time) { return time === null; }) ? null : Math.max(...times), session, perClient };
}

async function liveRestart() {
  const channel = process.env.RESUME_LIVE_CHANNEL;
  const root = runRoot("rrc-live-");
  const entry = { samples: [], ready: null };
  const proc = launch("C", channel, join(root, "client"), 150000, function(line) {
    if (line.startsWith("HRC_READY ")) entry.ready = JSON.parse(line.slice(10));
    if (line.startsWith("CT ")) { const value = JSON.parse(line.slice(3)); entry.samples.push({ t: value.at, audible: value.audible, packets: value.packets, hub: value.hub, peers: value.peers }); }
  });
  const waitStart = Date.now();
  while (Date.now() - waitStart < 60000 && (entry.samples.at(-1)?.packets ?? 0) < 100) await sleep(500);
  const heardBeforeKill = (entry.samples.at(-1)?.packets ?? 0) >= 100;
  await sleep(3000);
  const killMs = Date.now();
  const restart = spawn("npm", ["run", "live:restart"], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  let restartOutput = "";
  let restartDone = false;
  restart.stdout.on("data", function(chunk) { restartOutput += chunk; });
  restart.on("close", function() { restartDone = true; });
  const watchStart = Date.now();
  let resumeMs = null;
  let gap = null;
  const processTimeline = [];
  let lastProcessKey = "";
  while (Date.now() - watchStart < 120000) {
    await sleep(500);
    const pids = servicePids().join(",") + ",";
    const health = await fetch("http://127.0.0.1:" + String(process.env.RESUME_HEALTH_PORT ?? 8789) + "/health", { signal: AbortSignal.timeout(1500) }).then(function(response) { return response.status; }).catch(function() { return 0; });
    const key = pids + "|" + String(health);
    if (key !== lastProcessKey) { lastProcessKey = key; processTimeline.push({ afterRestartStartMs: Date.now() - killMs, pids, health }); }
    gap = gapResume(entry.samples, killMs, "packets");
    resumeMs = gap.resumeMs;
    if (resumeMs !== null && restartDone) break;
  }
  const timeline = [];
  let lastKey = "";
  for (const sample of entry.samples.filter(function(item) { return item.t >= killMs - 1000; })) {
    const key = String(sample.hub) + "|" + sample.peers.join(",");
    if (key !== lastKey) { lastKey = key; timeline.push({ afterRestartStartMs: sample.t - killMs, hub: sample.hub, peers: sample.peers }); }
  }
  proc.kill("SIGKILL");
  console.log("RESTART_RESUME_LIVE " + JSON.stringify({ channel, heardBeforeKill, gap, restartPass: /LIVE_RESTART_PASS/.test(restartOutput), processTimeline, timeline: timeline.slice(0, 16) }));
  assert.ok(heardBeforeKill, "the client never received RTP from the live bridge before the restart");
  assert.ok(resumeMs !== null, "RTP from the live bridge never resumed after the restart");
  process.exit(0);
}

async function main() {
  if (process.env.RESUME_LIVE_CHANNEL) { await liveRestart(); return; }
  const modes = (process.env.RESUME_MODES ?? "sigkill,sigterm").split(",");
  const results = [];
  for (const mode of modes) {
    const result = await runOnce(mode, Number(process.env.RESUME_CLIENTS ?? 3));
    results.push(result);
    console.log("RESTART_RESUME_RUN " + JSON.stringify(result));
  }
  for (const result of results) { judgeResume(result, maxResumeMs); judgeSession(result.session); }
  console.log("RESTART_RESUME_PASS " + results.map(function(result) { return result.mode + "=" + String(result.resumeMs) + "ms"; }).join(" ") + " limit=" + String(maxResumeMs) + "ms");
  process.exit(0);
}

const role = process.argv.find(function(arg) { return arg.startsWith("--role="); })?.slice(7);
if (process.argv.includes("--self-test")) selfTest();
else if (role) await child(role, process.argv.find(function(arg) { return arg.startsWith("--channel="); }).slice(10), process.argv.find(function(arg) { return arg.startsWith("--dir="); }).slice(6), Number(process.argv.find(function(arg) { return arg.startsWith("--life="); }).slice(7)));
else await main();
