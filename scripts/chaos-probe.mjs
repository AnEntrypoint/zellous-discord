import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { createDiscordRequest } from "./discord-rest.mjs";
import { redactText } from "../dist/redaction.js";
import { tolerate } from "./lib/env.mjs";
import { testChannelId } from "./lib/test-channel.mjs";

const HEALTH_PORT = 8793;
const sleep = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };

export function summarize(timeline) {
  const changes = [];
  let last = "";
  for (const row of timeline) {
    const key = [row.status, row.gatewayReady, row.relaysConnected, row.features.join("+"), row.alerts.join("+")].join("|");
    if (key !== last) { changes.push(row); last = key; }
  }
  return changes;
}

function relayServer(port) {
  const sockets = new Set();
  const events = [];
  let server = null;
  const listen = function() {
    server = new WebSocketServer({ port, host: "127.0.0.1" });
    server.on("connection", function(socket) {
      sockets.add(socket);
      socket.on("close", function() { sockets.delete(socket); });
      socket.on("message", function(raw) {
        let message;
        try { message = JSON.parse(String(raw)); } catch (error) { if (error instanceof SyntaxError) return; throw error; }
        if (message[0] === "REQ") socket.send(JSON.stringify(["EOSE", message[1]]));
        if (message[0] === "EVENT") { events.push({ kind: message[1].kind, content: message[1].content }); socket.send(JSON.stringify(["OK", message[1].id, true, ""])); }
      });
    });
  };
  listen();
  return {
    events,
    url: "ws://127.0.0.1:" + String(port),
    drop: async function() {
      for (const socket of sockets) socket.terminate();
      await new Promise(function(resolve) { server.close(resolve); });
    },
    restore: function() { listen(); },
    close: function() { for (const socket of sockets) socket.terminate(); tolerate(function() { server.close(); }); }
  };
}

async function main() {
  const relays = [18741, 18742, 18743, 18744].map(relayServer);
  const config = loadConfigFromEnvFile();
  const stateDir = mkdtempSync(join(tmpdir(), "zdb-chaos-"));
  for (const name of ["bridge-seed.json", "bridge-ledger.jsonl", "bridge-echoes.json", "forum-map.json", "voice-bridge-key.json"]) if (existsSync(join(config.bridgeStateDir, name))) copyFileSync(join(config.bridgeStateDir, name), join(stateDir, name));
  const rest = createDiscordRequest(config);
  const child = spawn(process.execPath, ["dist/cli.js", "serve"], {
    env: { ...process.env, ZDBRIDGE_PROBE: "1", RELAY_BUDGET_FILE: "/tmp/zdb-probe-budget-chaos-" + String(process.pid) + ".log", ZDBRIDGE_PROBE_FAULT: "chaos", ALERT_TICK_MS: "1000", GATEWAY_RECOVERY_GRACE_MS: "6000", BRIDGE_STATE_DIR: stateDir, ZELLOUS_RELAYS: relays.map(function(relay) { return relay.url; }).join(","), HEALTH_PORT: String(HEALTH_PORT), ZDBRIDGE_READ_ONLY: "1", VOICE_JOINS: "false", VOICE_PROBE_HZ: "0", VOICE_TEST_TONE_HZ: "0" },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", function(chunk) { output += chunk.toString(); });
  child.stderr.on("data", function(chunk) { output += chunk.toString(); });
  const started = Date.now();
  const timeline = [];
  const sample = async function() {
    const response = await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/health", { signal: AbortSignal.timeout(2000) }).catch(function() { return null; });
    if (!response) return null;
    const health = await response.json();
    const row = { t: Math.round((Date.now() - started) / 100) / 10, status: health.status, gatewayReady: health.gateway ? health.gateway.ready : null, relaysConnected: health.relays ? health.relays.connected.length : null, features: health.degradedFeatures, alerts: health.alerts, down: health.relays ? health.relays.down : [], health };
    timeline.push({ ...row, health: undefined });
    return row;
  };
  const until = async function(label, predicate, timeoutMs, stepMs = 250) {
    const begin = Date.now();
    while (Date.now() - begin < timeoutMs) {
      const row = await sample();
      if (row && predicate(row)) return { row, ms: Date.now() - begin };
      await sleep(stepMs);
    }
    throw new Error("timed out after " + String(timeoutMs) + " ms waiting for: " + label + "; last rows " + JSON.stringify(timeline.slice(-3)) + "; service output: " + redactText(output).slice(-400));
  };
  const heal = {};
  try {
    const baseline = (await until("baseline: gateway ready and 4 relays", function(row) { return row.gatewayReady === true && row.relaysConnected === 4; }, 120000)).row;
    assert.ok(["ok", "degraded-idle"].includes(baseline.status), "baseline status " + baseline.status);
    assert.equal((await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/ready")).status, 200);
    const base = baseline.status;

    await relays[3].drop();
    const one = await until("one relay down is reported", function(row) { return row.relaysConnected === 3; }, 30000);
    assert.ok(one.row.down.includes(relays[3].url), "the dropped relay is not named in relays.down");
    assert.ok(!one.row.features.includes("relays-below-quorum"), "one relay down is still at quorum 3");
    assert.equal(one.row.status, base, "status must not change while the quorum holds");
    relays[3].restore();
    heal.oneRelay = (await until("relay 4 reconnects", function(row) { return row.relaysConnected === 4; }, 120000)).ms;

    await relays[2].drop();
    await relays[3].drop();
    const two = await until("two relays down: below quorum and degraded", function(row) { return row.relaysConnected === 2 && row.features.includes("relays-below-quorum") && row.status === "degraded"; }, 30000);
    const belowAlert = await until("relays_below_quorum alert", function(row) { return row.alerts.includes("relays_below_quorum"); }, 120000, 1000);
    assert.equal((await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/ready")).status, 200, "ready must stay 200 while relays are down: the process is alive");
    relays[2].restore();
    relays[3].restore();
    heal.twoRelays = (await until("both relays back, status and alert cleared", function(row) { return row.relaysConnected === 4 && row.status === base && !row.alerts.includes("relays_below_quorum"); }, 150000)).ms;

    const counters = async function() {
      const text = await (await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/metrics")).text();
      return function(name) { const match = new RegExp("^" + name + " ([0-9.]+)$", "m").exec(text); return match ? Number(match[1]) : 0; };
    };
    const mirror = async function(label) {
      const marker = "zdb-chaos-" + label + "-" + randomUUID();
      const begin = Date.now();
      const created = await rest("POST", "/channels/" + testChannelId() + "/messages", { content: marker, allowed_mentions: { parse: [] } });
      try {
        while (Date.now() - begin < 45000) {
          if (relays.some(function(relay) { return relay.events.some(function(event) { return event.kind === 42 && event.content === marker; }); })) return Date.now() - begin;
          await sleep(500);
        }
        throw new Error("a Discord message posted after the " + label + " fault never reached the relays");
      } finally { await rest("DELETE", "/channels/" + testChannelId() + "/messages/" + created.id).catch(function() { return null; }); }
    };
    const before = await counters();
    heal.mirrorBefore = await mirror("baseline");

    child.stdin.write("flap-gateway 4000\n");
    await sleep(6000);
    const afterFlap = await counters();
    assert.ok(afterFlap("zdb_discord_gateway_resumes_total") + afterFlap("zdb_discord_gateway_reconnecting_total") > before("zdb_discord_gateway_resumes_total") + before("zdb_discord_gateway_reconnecting_total"), "the flap left no trace in the gateway counters");
    const afterFlapRow = await until("gateway ready again after the flap", function(row) { return row.gatewayReady === true && row.status === base; }, 60000, 200);
    heal.flapMirror = await mirror("flap");

    child.stdin.write("kill-gateway\n");
    let sawDown = null;
    const killEnd = await until("gateway kill visible, then rebuilt", function(row) {
      if (row.gatewayReady === false && !sawDown) sawDown = row;
      return sawDown !== null && row.gatewayReady === true && row.status === base && !row.features.includes("discord-gateway");
    }, 90000, 100);
    assert.ok(sawDown, "the gateway kill was never visible in /health");
    assert.ok(sawDown.features.includes("discord-gateway"), "gateway down must be a degraded feature, got " + JSON.stringify(sawDown.features));
    assert.equal(sawDown.status, "degraded", "gateway down must read degraded, got " + sawDown.status);
    heal.gatewayKill = killEnd.ms;
    const after = await counters();
    assert.ok(after("zdb_discord_gateway_rebuilds_total") >= 1, "the client was not rebuilt");
    assert.equal(after("zdb_discord_gateway_ready"), 1);
    assert.equal(after("zdb_relays_connected"), 4);
    heal.killMirror = await mirror("kill");
    assert.ok(afterFlapRow.row.relaysConnected === 4);
    console.log("CHAOS_PROBE_PASS baseline=" + base + " healMs=" + JSON.stringify(heal) + " duringOneRelay=" + one.row.status + " duringTwoRelays=" + two.row.status + "/" + JSON.stringify(two.row.features) + " duringGatewayKill=" + sawDown.status + "/" + JSON.stringify(sawDown.features) + " alertsSeen=relays_below_quorum");
    console.log("CHAOS_TIMELINE " + JSON.stringify(summarize(timeline)));
  } finally {
    tolerate(function() { child.kill("SIGTERM"); });
    for (const relay of relays) relay.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
}

function selfTest() {
  const rows = [
    { t: 1, status: "degraded-idle", gatewayReady: true, relaysConnected: 4, features: ["per-user-voice-reflection"], alerts: [] },
    { t: 2, status: "degraded-idle", gatewayReady: true, relaysConnected: 4, features: ["per-user-voice-reflection"], alerts: [] },
    { t: 3, status: "degraded", gatewayReady: false, relaysConnected: 4, features: ["per-user-voice-reflection", "discord-gateway"], alerts: [] }
  ];
  assert.equal(summarize(rows).length, 2);
  assert.equal(summarize([]).length, 0);
  console.log("CHAOS_PROBE_SELF_TEST_PASS cases=2");
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
