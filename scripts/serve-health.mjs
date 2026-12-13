import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { findSecretPattern, redactText } from "../dist/redaction.js";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { emptyVoiceProof, mergeVoiceProof, voiceReadiness } from "../dist/voice/readiness.js";
import { loadEvidence } from "../dist/voice/evidence.js";
import { tolerate } from "./lib/env.mjs";
import { DEFAULT_RANGE, readUdpPublish } from "./lib/udp-publish.mjs";
import { expectedDegraded, serveFailure, settle } from "./lib/serve-expect.mjs";

function findSecretPatternName(value) {
  return redactText(value);
}

const port = 8790;
const SETTLE_MS = 90000;
const child = spawn(process.execPath, ["dist/cli.js", "serve"], {
  env: { ...process.env, ZDBRIDGE_PROBE: "1", HEALTH_PORT: String(port), DISCORD_PRIVILEGED_INTENTS: "false", ZDBRIDGE_READ_ONLY: "1", VOICE_JOINS: "false", VOICE_PROBE_HZ: "0", VOICE_TEST_TONE_HZ: "0" },
  stdio: ["ignore", "pipe", "pipe"]
});

process.on("exit", function() { tolerate(function() { if (child.exitCode === null) child.kill("SIGKILL"); }); });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, function() { tolerate(function() { child.kill("SIGKILL"); }); process.exit(130); });
let output = "";
child.stdout.on("data", function(chunk) { output += chunk.toString(); });
child.stderr.on("data", function(chunk) { output += chunk.toString(); });

let response = null;
for (let attempt = 0; attempt < 30 && !response; attempt += 1) {
  await new Promise(function(resolve) { setTimeout(resolve, 1000); });
  try { response = await fetch("http://127.0.0.1:" + String(port) + "/health", { signal: AbortSignal.timeout(2000) }); } catch { response = null; }
}
if (!response) {
  child.kill("SIGTERM");
  throw new Error("health fetch failed; redacted service output: " + findSecretPatternName(output).slice(0, 2000));
}
assert.equal(response.status, 200);
const expectedConfig = loadConfigFromEnvFile(".env", { ...process.env, DISCORD_PRIVILEGED_INTENTS: "false", HEALTH_PORT: String(port) });
const carried = loadEvidence(expectedConfig.bridgeStateDir);
const readiness = voiceReadiness(expectedConfig, mergeVoiceProof(emptyVoiceProof(), carried ? carried.proof : null));
const expected = expectedDegraded({ privileged: expectedConfig.privilegedIntentsEnabled, voiceComplete: readiness.complete });
const began = Date.now();
const { health, judged } = await settle(async function() { return await (await fetch("http://127.0.0.1:" + String(port) + "/health", { signal: AbortSignal.timeout(5000) })).json(); }, expected, { waitMs: SETTLE_MS, stepMs: 2000 });
const settledMs = Date.now() - began;
assert.equal(serveFailure(judged), null, serveFailure(judged) + " after " + String(settledMs) + " ms; output: " + findSecretPatternName(output).slice(-1500));
assert.ok(["ok", "degraded", "degraded-idle"].includes(health.status));
assert.equal(health.privilegedIntentsEnabled, expectedConfig.privilegedIntentsEnabled, "privileged-intent source of truth mismatch");
assert.equal(health.gatewayIntents.includes("32768"), expectedConfig.privilegedIntentsEnabled, "gateway intent mismatch");
assert.ok(health.voiceTokenCount >= 1, "no voice token configured");
assert.equal(health.voiceTokenCount, expectedConfig.voiceTokens.length);
assert.equal(health.ledgerHygiene.rewrittenAtStart, 0, "a probe serve rewrote the ledger it only reads");
assert.equal(health.startup.channelListReads, 1, "startup read the Discord channel list " + String(health.startup.channelListReads) + " times");
assert.equal(health.voiceReflectionComplete, readiness.voiceReflectionComplete);
assert.equal(health.voiceTokenCount, readiness.voiceTokenCount);
assert.equal(health.voiceReadinessReason, readiness.reason);
assert.equal(health.voicePoolState, readiness.voicePoolState);
if (readiness.complete) {
  assert.equal(health.voiceReflectionComplete, true);
  assert.ok(!health.degradedFeatures.includes("per-user-voice-reflection"));
  assert.equal(health.status, health.degradedFeatures.length === 0 ? "ok" : "degraded");
} else {
  assert.ok(["degraded", "degraded-idle"].includes(health.status));
  assert.equal(health.voiceReflectionComplete, false);
  assert.ok(health.degradedFeatures.includes("per-user-voice-reflection"));
}
assert.ok(["idle", "active", "broken", "unavailable"].includes(health.voiceActivity.state), "voiceActivity missing");
assert.ok(Array.isArray(health.alerts));
assert.ok("sideChats" in health && "channelList" in health && "carry" in health, "health lacks the side chat, channel list or carry report");
const metricsResponse = await fetch("http://127.0.0.1:" + String(port) + "/metrics", { signal: AbortSignal.timeout(5000) });
assert.equal(metricsResponse.status, 200);
const metricsText = await metricsResponse.text();
for (const name of ["zdb_log_info_total", "zdb_bridge_uptime_seconds", "zdb_ledger_messages", "zdb_voice_frames_discord_to_zellous_total", "zdb_voice_frames_zellous_to_discord_total", "zdb_voice_rtp_received_total", "zdb_voice_idle", "zdb_voice_broken", "zdb_alerts_firing"]) assert.ok(metricsText.includes(name + " "), "metrics missing " + name);
assert.equal(findSecretPattern(metricsText), null);
assert.equal((await fetch("http://127.0.0.1:" + String(port) + "/ready", { signal: AbortSignal.timeout(5000) })).status, 200);
assert.equal(findSecretPattern(output), null);

const pid = child.pid;
child.kill("SIGTERM");
if (child.exitCode === null) {
  await Promise.race([once(child, "exit"), new Promise(function(resolve) { setTimeout(resolve, 2000); })]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

const udp = await readUdpPublish({ range: expectedConfig.voiceUdpPortRange ?? DEFAULT_RANGE });
console.log("SERVE_UDP_INBOUND verdict=" + udp.verdict + " range=" + udp.range + " configured=" + String(Boolean(expectedConfig.voiceUdpPortRange)) + " capableServers=" + String(udp.capable) + " unsolicitedReplies=" + String(udp.unsolicited));

console.log("SERVE_HEALTH_PASS pid=" + String(pid) + " status=" + health.status + " expectedOnly=" + health.degradedFeatures.join(",") + " policyRead=" + health.policyReads.health + " settledMs=" + String(settledMs) + " tokenExposure=false");