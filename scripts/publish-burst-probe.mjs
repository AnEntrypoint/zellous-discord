import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
import { redactText } from "../dist/redaction.js";
import { tolerate } from "./lib/env.mjs";

const RELAY_LIMIT = 70;
const BURST = 10;
const PER_MINUTE = 54;
const HEALTH_PORT = 8792;

function fakeRelay() {
  const received = [];
  const rejected = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  server.on("connection", function(socket) {
    socket.on("message", function(raw) {
      let message;
      try { message = JSON.parse(String(raw)); } catch (error) { if (error instanceof SyntaxError) return; throw error; }
      if (message[0] === "REQ") socket.send(JSON.stringify(["EOSE", message[1]]));
      if (message[0] !== "EVENT") return;
      const event = message[1];
      const now = Date.now();
      const inWindow = received.filter(function(item) { return now - item.at < 60000; }).length;
      if (inWindow >= RELAY_LIMIT) {
        rejected.push({ id: event.id, at: now });
        socket.send(JSON.stringify(["OK", event.id, false, "rate-limited: too many events from your IP (" + String(RELAY_LIMIT) + "/60s)"]));
        return;
      }
      received.push({ at: now, kind: event.kind, id: event.id, d: (event.tags.find(function(tag) { return tag[0] === "d"; }) || [])[1], content: event.content });
      socket.send(JSON.stringify(["OK", event.id, true, ""]));
    });
  });
  return { server, received, rejected, port: function() { return server.address().port; } };
}

export function maxInSlidingMinute(times) {
  let worst = 0;
  for (const at of times) worst = Math.max(worst, times.filter(function(time) { return time > at - 60000 && time <= at; }).length);
  return worst;
}

async function run(label, gateOff) {
  const relay = fakeRelay();
  await new Promise(function(resolve) { relay.server.on("listening", resolve); if (relay.server.address()) resolve(); });
  const child = spawn(process.execPath, ["dist/cli.js", "serve"], {
    env: { ...process.env, ZDBRIDGE_PROBE: "1", RELAY_BUDGET_FILE: "/tmp/zdb-probe-budget-burst-" + String(process.pid) + ".log", ZDBRIDGE_PROBE_FAULT: "publish-burst", PROBE_BURST_DELAY_MS: "6000", ALERT_TICK_MS: "1000", RELAY_PUBLISH_GATE: gateOff ? "off" : "on", RELAY_PUBLISH_BURST: String(BURST), RELAY_PUBLISH_PER_MINUTE: String(PER_MINUTE), ZELLOUS_RELAYS: "ws://127.0.0.1:" + String(relay.port()), HEALTH_PORT: String(HEALTH_PORT), ZDBRIDGE_READ_ONLY: "1", VOICE_JOINS: "false", VOICE_PROBE_HZ: "0", VOICE_TEST_TONE_HZ: "0" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", function(chunk) { output += chunk.toString(); });
  child.stderr.on("data", function(chunk) { output += chunk.toString(); });
  const metric = async function(name) {
    const response = await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/metrics", { signal: AbortSignal.timeout(3000) }).catch(function() { return null; });
    if (!response) return null;
    const match = new RegExp("^" + name + " ([0-9.]+)$", "m").exec(await response.text());
    return match ? Number(match[1]) : 0;
  };
  const evidence = { label, maxDepth: 0, alertSeen: false };
  try {
    const started = Date.now();
    const deadline = started + (gateOff ? 30000 : 120000);
    let burstSeen = false;
    while (Date.now() < deadline) {
      await new Promise(function(resolve) { setTimeout(resolve, 500); });
      const depth = await metric("zdb_publish_queue_depth");
      if (depth === null) continue;
      evidence.maxDepth = Math.max(evidence.maxDepth, depth);
      const burstEvents = relay.received.filter(function(item) { return item.d && item.d.startsWith("zdb-burst-"); }).length + relay.rejected.length;
      if (burstEvents > 0) burstSeen = true;
      if (!gateOff) {
        const health = await (await fetch("http://127.0.0.1:" + String(HEALTH_PORT) + "/health", { signal: AbortSignal.timeout(3000) })).json().catch(function() { return null; });
        if (health && health.alerts && health.alerts.includes("publish_dropped")) evidence.alertSeen = true;
        const delivered = relay.received.filter(function(item) { return item.d === "zdb-burst-same"; }).length;
        if (burstSeen && depth === 0 && delivered >= 1 && evidence.alertSeen) break;
      } else if (burstSeen && relay.rejected.length > 0) break;
    }
    evidence.received = relay.received.length;
    evidence.rejected = relay.rejected.length;
    evidence.maxPerMinute = maxInSlidingMinute(relay.received.map(function(item) { return item.at; }));
    evidence.distinct = new Set(relay.received.filter(function(item) { return item.d && item.d.startsWith("zdb-burst-") && item.d !== "zdb-burst-same"; }).map(function(item) { return item.d; })).size;
    evidence.same = relay.received.filter(function(item) { return item.d === "zdb-burst-same"; }).map(function(item) { return item.content; });
    evidence.ephemeral = relay.received.filter(function(item) { return item.kind === 20042; }).length;
    evidence.coalesced = await metric("zdb_publish_coalesced_total");
    evidence.droppedStale = await metric("zdb_publish_dropped_stale_total");
    evidence.sent = await metric("zdb_publish_sent_total");
    evidence.queued = await metric("zdb_publish_queued_total");
    return evidence;
  } catch (error) {
    throw new Error(String(error.message) + "; service output: " + redactText(output).slice(-500));
  } finally {
    tolerate(function() { child.kill("SIGTERM"); });
    tolerate(function() { relay.server.close(); });
    await new Promise(function(resolve) { setTimeout(resolve, 1500); });
  }
}

function selfTest() {
  assert.equal(maxInSlidingMinute([0, 1000, 2000, 61000]), 3);
  assert.equal(maxInSlidingMinute([]), 0);
  console.log("PUBLISH_BURST_PROBE_SELF_TEST_PASS cases=2");
}

async function main() {
  const control = await run("control (gate off)", true);
  assert.ok(control.rejected >= 1, "control: with the gate off the burst must trip the relay limit, otherwise this probe cannot fail: " + JSON.stringify(control));
  const gated = await run("gated", false);
  assert.equal(gated.rejected, 0, "gated: the relay rejected " + String(gated.rejected) + " events");
  assert.ok(gated.maxPerMinute <= BURST + PER_MINUTE, "gated: " + String(gated.maxPerMinute) + " events in one minute, bound is " + String(BURST + PER_MINUTE));
  assert.ok(gated.maxDepth >= 20, "gated: the queue never held the burst, max depth " + String(gated.maxDepth));
  assert.equal(gated.distinct, 60, "gated: every distinct event must be delivered, got " + String(gated.distinct));
  assert.deepEqual(gated.same, ["19"], "gated: the same-key burst must deliver only the newest event, got " + JSON.stringify(gated.same));
  assert.equal(gated.ephemeral, 0, "gated: stale ephemeral events must be dropped, not sent late");
  assert.ok(gated.coalesced >= 19, "gated: coalesced " + String(gated.coalesced));
  assert.ok(gated.droppedStale >= 10, "gated: dropped stale " + String(gated.droppedStale));
  assert.equal(gated.alertSeen, true, "gated: the publish_dropped alert never opened");
  console.log("PUBLISH_BURST_PROBE_PASS control={rejected:" + String(control.rejected) + ",received:" + String(control.received) + "} gated=" + JSON.stringify(gated));
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
