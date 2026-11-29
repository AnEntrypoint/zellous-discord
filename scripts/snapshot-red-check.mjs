import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { bridgeSecretKey, ownerHex, resolveServerId } from "../dist/identity.js";
import { discordInventory, liveInventory } from "../dist/live/inventory.js";
import { findSecretPattern, redactText } from "../dist/redaction.js";
import { emptyVoiceProof, mergeVoiceProof, voiceReadiness } from "../dist/voice/readiness.js";
import { loadEvidence } from "../dist/voice/evidence.js";
import { readFileSync } from "node:fs";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { tolerate } from "./lib/env.mjs";

function ids(rooms) {
  return rooms.map(function(room) { return String(room.discordId); }).sort();
}

function assertNoCreatedChannels(before, after) {
  const beforeSet = new Set(before);
  const created = after.filter(function(id) { return !beforeSet.has(id); });
  assert.equal(created.length, 0, "startup created Discord channels: " + created.join(","));
  assert.equal(after.length, before.length, "Discord channel count changed");
}

function selfTest() {
  let threw = false;
  try { assertNoCreatedChannels(["1", "2"], ["1", "2", "3"]); } catch { threw = true; }
  assert.ok(threw, "channel creation did not fail");
  console.log("SNAPSHOT_RED_CHECK_SELF_TEST_PASS");
}

async function main() {
  if (process.argv.includes("--self-test")) { selfTest(); return; }
  const config = loadConfigFromEnvFile();
  bridgeSecretKey(config);
  const owner = ownerHex(config);
  const serverId = resolveServerId(config, owner);
  const backup = JSON.parse(readFileSync("data/snapshot-backup.json", "utf8"));
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  const expected = await pool.get(config.nostrRelays, { ids: [backup.publishedEventId] }, { maxWait: 8000 });
  pool.destroy();
  assert.equal(expected?.id, backup.publishedEventId, "expected snapshot does not already exist on relays");
  const before = ids(await discordInventory(config));
  const port = 8794;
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
  if (!response) { child.kill("SIGKILL"); throw new Error("health fetch failed after 30 attempts; redacted output: " + redactText(output).slice(0, 2000)); }
  if (response.status !== 200) { child.kill("SIGKILL"); throw new Error("health returned " + String(response.status) + "; redacted output: " + redactText(output).slice(0, 2000)); }
  let health;
  try { health = await response.json(); } catch (error) { child.kill("SIGKILL"); throw error; }
  try {
  assert.ok(["degraded", "degraded-idle"].includes(health.status));
  assert.equal(health.privilegedIntentsEnabled, false);
  const carried = loadEvidence(config.bridgeStateDir);
  assert.equal(health.voiceReflectionComplete, voiceReadiness(loadConfigFromEnvFile(".env", { ...process.env, DISCORD_PRIVILEGED_INTENTS: "false", HEALTH_PORT: String(port) }), mergeVoiceProof(emptyVoiceProof(), carried ? carried.proof : null)).complete);
  assert.equal(findSecretPattern(output), null);
  } catch (error) { child.kill("SIGKILL"); throw error; }
  const pid = child.pid;
  child.kill("SIGTERM");
  if (child.exitCode === null) {
    await Promise.race([once(child, "exit"), new Promise(function(resolve) { setTimeout(resolve, 2000); })]);
    if (child.exitCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
  }
  const after = ids(await discordInventory(config));
  assertNoCreatedChannels(before, after);
  console.log("SNAPSHOT_RED_CHECK_PASS pid=" + String(pid) + " before=" + String(before.length) + " after=" + String(after.length) + " created=0 tokenExposure=false");
}

await main();