import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO } from "./lib/issues.mjs";

const PORT = 18760;
const KINDS = ["relays-below-quorum", "gateway-down", "slash-commands-unregistered", "watchdog-cap", "backup-failed"];

function gh(args) {
  return JSON.parse(execFileSync("gh", [...args, "--repo", REPO], { encoding: "utf8", timeout: 45000 }));
}

async function waitForOpen(expected, numbers) {
  const begin = Date.now();
  let open = openProbeIssues();
  while (Date.now() - begin < 40000 && (open.length !== expected || (numbers && JSON.stringify(open.map(function(item) { return item.number; }).sort()) !== JSON.stringify(numbers)))) {
    await new Promise(function(resolve) { setTimeout(resolve, 2000); });
    open = openProbeIssues();
  }
  return open;
}

function openProbeIssues() {
  return gh(["issue", "list", "--state", "open", "--label", "alert-probe", "--json", "number,title,body,labels", "--limit", "50"]);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "zdb-issues-"));
  const backupDir = join(dir, "backups");
  mkdirSync(backupDir);
  const watchdogFile = join(dir, "watchdog.json");
  const stateFile = join(dir, "alert-issues.json");
  const health = { status: "degraded", alerts: ["relays_below_quorum", "discord_gateway_down", "sb_commands_unregistered"], relays: { configured: 4, connected: 2, down: ["wss://a", "wss://b"], quorum: 3 }, gateway: { ready: false, recovering: true } };
  let serving = true;
  const server = createServer(function(request, response) {
    if (!serving) { request.socket.destroy(); return; }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(health));
  });
  await new Promise(function(resolve) { server.listen(PORT, "127.0.0.1", resolve); });
  const setBroken = function() {
    writeFileSync(watchdogFile, JSON.stringify({ failures: 0, restarts: [1, 2, 3], circuitOpenAt: Date.now(), capHits: 1 }));
    writeFileSync(join(backupDir, "last-run.json"), JSON.stringify({ ok: false, at: new Date().toISOString(), error: "probe: the seed is missing" }));
  };
  const setClear = function() {
    health.alerts = [];
    health.status = "degraded-idle";
    writeFileSync(watchdogFile, JSON.stringify({ failures: 0, restarts: [], circuitOpenAt: null, capHits: 1 }));
    writeFileSync(join(backupDir, "last-run.json"), JSON.stringify({ ok: true, at: new Date().toISOString() }));
  };
  const notifier = function() {
    return new Promise(function(resolve, reject) {
      const child = spawn(process.execPath, ["scripts/alert-issues.mjs", "--port=" + String(PORT), "--watchdog-file=" + watchdogFile, "--backup-dir=" + backupDir, "--state-file=" + stateFile, "--alert-log=" + join(dir, "none.log"), "--label-prefix=alert-probe:", "--base-label=alert-probe", "--title-prefix=[PROBE] ", "--clear-checks=2"], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", function(chunk) { out += chunk.toString(); });
      child.stderr.on("data", function(chunk) { err += chunk.toString(); });
      child.on("close", function(status) {
        if (status !== 0) reject(new Error("notifier failed: " + err.slice(-400)));
        else resolve(out.split(String.fromCharCode(10)).filter(function(line) { return line.startsWith("ALERT_ISSUES 20"); }).join(" | "));
      });
    });
  };
  const evidence = {};
  try {
    setBroken();
    evidence.first = await notifier();
    let open = await waitForOpen(KINDS.length);
    assert.equal(open.length, KINDS.length, evidence.first + " | one issue per alert kind expected, got " + String(open.length) + ": " + JSON.stringify(open.map(function(item) { return item.title; })));
    for (const kind of KINDS) assert.equal(open.filter(function(item) { return item.labels.some(function(label) { return label.name === "alert-probe:" + kind; }); }).length, 1, "kind " + kind + " must have exactly one open issue");
    const numbers = open.map(function(item) { return item.number; }).sort();
    evidence.issues = numbers;

    evidence.repeat = [await notifier(), await notifier()].join(" || ") || "(no output: nothing to do)";
    assert.deepEqual((await waitForOpen(KINDS.length)).map(function(item) { return item.number; }).sort(), numbers, "repeating the same alerts must not open or change issues");

    health.relays.connected = 1;
    health.relays.down = ["wss://a", "wss://b", "wss://c"];
    evidence.changed = await notifier();
    open = await waitForOpen(KINDS.length, numbers);
    assert.deepEqual(open.map(function(item) { return item.number; }).sort(), numbers, "changed details must edit the same issues");
    assert.match(open.find(function(item) { return item.title.includes("Relays below quorum"); }).body, /"connected":1/, "the relay issue body must carry the new details");

    rmSync(stateFile);
    evidence.lostState = await notifier();
    assert.deepEqual((await waitForOpen(KINDS.length, numbers)).map(function(item) { return item.number; }).sort(), numbers, "a lost state file must not duplicate issues");

    serving = false;
    evidence.unreachable = await notifier();
    assert.equal((await waitForOpen(KINDS.length)).length, KINDS.length, "an unreachable service must not close the relay or gateway issues");

    serving = true;
    setClear();
    const first = await notifier();
    assert.equal((await waitForOpen(KINDS.length)).length, KINDS.length, "the debounce must keep the issues open after one clear check");
    const second = await notifier();
    evidence.clearing = first + " || " + second;
    assert.equal((await waitForOpen(0)).length, 0, "two consecutive clear checks must close every issue");
    const closed = gh(["issue", "list", "--state", "closed", "--label", "alert-probe", "--json", "number,comments", "--limit", "20"]).filter(function(item) { return numbers.includes(item.number); });
    assert.equal(closed.length, KINDS.length);
    for (const issue of closed) assert.ok(issue.comments.some(function(comment) { return /Cleared at/.test(comment.body); }), "issue #" + String(issue.number) + " has no clearing comment");
    console.log("ALERT_ISSUES_PROBE_PASS " + JSON.stringify(evidence));
  } finally {
    for (const issue of openProbeIssues()) execFileSync("gh", ["issue", "close", String(issue.number), "--comment", "Probe cleanup.", "--repo", REPO], { timeout: 45000 });
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
