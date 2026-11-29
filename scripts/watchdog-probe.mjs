import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { tolerate } from "./lib/env.mjs";

const PORT = 8795;
const sleep = function(ms) { return new Promise(function(resolve) { setTimeout(resolve, ms); }); };

async function ready() {
  return await fetch("http://127.0.0.1:" + String(PORT) + "/ready", { signal: AbortSignal.timeout(2000) }).then(function(response) { return response.status; }, function() { return 0; });
}

async function waitReady(label, timeoutMs) {
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    if (await ready() === 200) return Date.now() - begin;
    await sleep(500);
  }
  throw new Error("timed out waiting for " + label);
}

function probePid() {
  const found = spawnSync("pgrep", ["-f", "HEALTH_PORT_MARK_" + String(PORT)], { encoding: "utf8" });
  return found.stdout.split(String.fromCharCode(10)).map(Number).filter(function(pid) { return pid > 0 && pid !== process.pid; });
}

async function main() {
  const config = loadConfigFromEnvFile();
  const dir = mkdtempSync(join(tmpdir(), "zdb-watchdog-"));
  const stateDir = join(dir, "state");
  spawnSync("mkdir", ["-p", stateDir]);
  for (const name of ["bridge-seed.json", "bridge-ledger.jsonl", "bridge-echoes.json", "forum-map.json", "voice-bridge-key.json"]) if (existsSync(join(config.bridgeStateDir, name))) copyFileSync(join(config.bridgeStateDir, name), join(stateDir, name));
  const relay = new WebSocketServer({ port: 18751, host: "127.0.0.1" });
  relay.on("connection", function(socket) {
    socket.on("message", function(raw) {
      let message;
      try { message = JSON.parse(String(raw)); } catch (error) { if (error instanceof SyntaxError) return; throw error; }
      if (message[0] === "REQ") socket.send(JSON.stringify(["EOSE", message[1]]));
      if (message[0] === "EVENT") socket.send(JSON.stringify(["OK", message[1].id, true, ""]));
    });
  });
  const env = { ...process.env, ZDBRIDGE_PROBE: "1", ZELLOUS_RELAYS: "ws://127.0.0.1:18751", HEALTH_PORT: String(PORT), BRIDGE_STATE_DIR: stateDir, ZDBRIDGE_READ_ONLY: "1", VOICE_JOINS: "false", VOICE_PROBE_HZ: "0", VOICE_TEST_TONE_HZ: "0" };
  const startArgv = [process.execPath, "-e", "const fs=require('fs');const fd=fs.openSync(process.argv[1],'a');const c=require('child_process').spawn(process.execPath,['dist/cli.js','serve','HEALTH_PORT_MARK_" + String(PORT) + "'],{env:JSON.parse(process.env.PROBE_ENV),detached:true,stdio:['ignore',fd,fd]});c.unref();let n=0;const t=setInterval(async()=>{n+=1;try{const r=await fetch('http://127.0.0.1:" + String(PORT) + "/ready');if(r.status===200){console.log('PROBE_RESTART_READY');process.exit(0)}}catch(e){}if(n>120)process.exit(1)},500)", join(dir, "probe.log")];
  const startProbe = function() { return spawnSync(startArgv[0], startArgv.slice(1), { env: { ...process.env, PROBE_ENV: JSON.stringify(env) }, encoding: "utf8", timeout: 120000 }); };
  const watchdogArgs = ["scripts/watchdog.mjs", "--port=" + String(PORT), "--state-file=" + join(dir, "watchdog.json"), "--window-lock=" + join(dir, "window.lock"), "--log=" + join(dir, "watchdog.log"), "--failures=2", "--min-gap-ms=1", "--count-processes=no", "--restart-argv=" + JSON.stringify(startArgv.slice(0, 2).concat([startArgv[2], join(dir, "probe.log")]))];
  const runWatchdog = function() {
    const result = spawnSync(process.execPath, watchdogArgs, { env: { ...process.env, PROBE_ENV: JSON.stringify(env) }, encoding: "utf8", timeout: 200000 });
    const line = result.stdout.split(String.fromCharCode(10)).find(function(item) { return item.startsWith("WATCHDOG"); }) ?? "";
    return { line, action: line.startsWith("WATCHDOG_OK") ? "none" : (JSON.parse(line.slice(9)).action), record: line.startsWith("WATCHDOG ") ? JSON.parse(line.slice(9)) : null, exit: result.status };
  };
  const evidence = {};
  try {
    const started = startProbe();
    assert.match(started.stdout, /PROBE_RESTART_READY/, "the probe instance did not start: " + started.stdout.slice(-200) + readFileSync(join(dir, "probe.log"), "utf8").slice(-300));
    assert.equal(runWatchdog().action, "none");

    const firstPid = probePid()[0];
    assert.ok(firstPid > 0, "probe pid not found");
    process.kill(firstPid, "SIGKILL");
    await sleep(1500);
    assert.equal(await ready(), 0, "the probe must be dead");
    const first = runWatchdog();
    assert.equal(first.action, "wait");
    assert.equal(first.record.reason, "NO_PROCESS");
    const second = runWatchdog();
    assert.equal(second.action, "restart", "the second consecutive failure must restart: " + second.line);
    assert.equal(second.record.restartExit, 0, "the restart command failed: " + second.line);
    evidence.restartAfterKillMs = await waitReady("the probe after the watchdog restart", 60000);
    evidence.secondPidDiffers = probePid()[0] !== firstPid;
    assert.ok(evidence.secondPidDiffers, "the probe pid did not change");
    assert.equal(runWatchdog().action, "none");

    process.kill(probePid()[0], "SIGKILL");
    await sleep(1500);
    writeFileSync(join(dir, "window.lock"), JSON.stringify({ pid: process.pid, part: "b", at: new Date().toISOString() }));
    const skips = [runWatchdog(), runWatchdog(), runWatchdog()];
    assert.ok(skips.every(function(item) { return item.action === "skip"; }), "a running witness window must pause the watchdog: " + JSON.stringify(skips.map(function(item) { return item.action; })));
    assert.equal(await ready(), 0, "the probe must stay down during the window");
    rmSync(join(dir, "window.lock"));
    const after = [runWatchdog(), runWatchdog()];
    assert.deepEqual(after.map(function(item) { return item.action; }), ["wait", "restart"]);
    evidence.restartAfterWindowMs = await waitReady("the probe after the window", 60000);

    const log = readFileSync(join(dir, "watchdog.log"), "utf8").trim().split(String.fromCharCode(10)).map(function(line) { return JSON.parse(line); });
    evidence.logActions = log.map(function(item) { return item.action; });
    const state = JSON.parse(readFileSync(join(dir, "watchdog.json"), "utf8"));
    assert.equal(state.restarts.length, 2);
    assert.equal(statModeOk(join(dir, "watchdog.json")), true);
    console.log("WATCHDOG_PROBE_PASS " + JSON.stringify(evidence));
  } finally {
    for (const pid of probePid()) tolerate(function() { process.kill(pid, "SIGKILL"); });
    tolerate(function() { relay.close(); });
    rmSync(dir, { recursive: true, force: true });
  }
}

function statModeOk(path) {
  return (spawnSync("stat", ["-c", "%a", path], { encoding: "utf8" }).stdout.trim()) === "600";
}

await main();
