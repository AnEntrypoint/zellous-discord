import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { openSync, closeSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { findSecretPattern, redactText } from "../dist/redaction.js";
import { scratchRoot, serviceLines, tolerate } from "./lib/env.mjs";
import { dropLock, takeLock } from "./lib/lock.mjs";


function assertOneService(lines) {
  assert.equal(lines.length, 1, "expected exactly one live service");
  const pid = Number(lines[0].trim().split(/\s+/)[0]);
  assert.ok(pid > 0, "invalid live service PID");
  return pid;
}

function processState(pid) {
  try {
    const stat = readFileSync("/proc/" + String(pid) + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/)[0];
  } catch { return null; }
}

function assertStopped(state) {
  assert.ok(!state || state === "Z", "live service PID did not stop");
}

async function stopByPid(pid, port) {
  try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  tolerate(function() { execFileSync("timeout", ["15", "tail", "--pid=" + String(pid), "-f", "/dev/null"], { stdio: "ignore" }); });
  let state = processState(pid);
  if (state && state !== "Z") tolerate(function() { process.kill(pid, "SIGKILL"); });
  for (let attempt = 0; attempt < 10; attempt += 1) {
    state = processState(pid);
    if (!state || state === "Z") break;
    await new Promise(function(resolve) { setTimeout(resolve, 500); });
  }
  assertStopped(processState(pid));
  const answered = await fetch("http://127.0.0.1:" + String(port) + "/health", { signal: AbortSignal.timeout(1000) }).then(function(response) { return response.status; }, function() { return 0; });
  assert.notEqual(answered, 200, "live service health still answers");
}

export const READY_CEILING_MS = 180000;
export const SLOW_READY_MS = 15000;

export function startSteps(log) {
  const steps = [];
  let waits = 0;
  let waitedMs = 0;
  for (const line of log.split("\n")) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (typeof entry.message !== "string") continue;
    if (entry.message.endsWith("start step")) steps.push(String(entry.meta?.step).replace(/ /g, "-") + "=" + String(entry.meta?.sinceStartMs));
    if (entry.message.startsWith("discord rest rate limited")) { waits += 1; waitedMs += Number(entry.meta?.waitMs ?? 0); }
  }
  return "LIVE_RESTART_STEPS " + steps.join(" ") + " discordRateLimitWaits=" + String(waits) + " waitedMs=" + String(waitedMs);
}

export async function healthReady(port, logPath, alive, ceilingMs = READY_CEILING_MS) {
  const deadline = Date.now() + ceilingMs;
  while (Date.now() < deadline && alive()) {
    const response = await fetch("http://127.0.0.1:" + String(port) + "/health", { signal: AbortSignal.timeout(2000) }).catch(function() { return null; });
    if (response && response.status === 200) return await response.json();
    await new Promise(function(resolve) { setTimeout(resolve, 500); });
  }
  throw new Error((alive() ? "live service health did not answer in " + String(ceilingMs) + " ms" : "live service exited before health answered") + "; log=" + redactText(readFileSync(logPath, "utf8")).slice(-800));
}

export function restartNotice(health) {
  if (!health) return "LIVE_RESTART_NOTICE no health answer before the restart; proceeding";
  const sessions = Array.isArray(health.voiceSessions) ? health.voiceSessions : [];
  const humans = Number(health.voiceActivity?.humans ?? 0);
  const where = sessions.map(function(session) { return String(session.channelId) + ":" + String(session.discordHumanCount ?? 0) + " discord " + String(session.zellousHumanCount ?? 0) + " zellous"; }).join(", ");
  const guests = Number(health.guests?.present ?? 0);
  return "LIVE_RESTART_NOTICE in voice now: humans=" + String(humans) + " guestsShown=" + String(guests) + (where ? " channels=[" + where + "]" : "") + " activity=" + String(health.voiceActivity?.state ?? "unknown") + "; restarting anyway, a rejoin takes seconds";
}

function selfTest() {
  assert.match(restartNotice({ voiceActivity: { humans: 1, state: "active" }, voiceSessions: [{ channelId: "c1", discordHumanCount: 1, zellousHumanCount: 0 }], guests: { present: 1 } }), /humans=1 guestsShown=1 channels=\[c1:1 discord 0 zellous\].*restarting anyway/);
  assert.match(restartNotice(null), /proceeding/);
  assertOneService(["996828 node dist/cli.js serve"]);
  let threw = false;
  try { assertOneService([]); } catch { threw = true; }
  assert.ok(threw, "missing live service did not fail");
  threw = false;
  try { assertOneService(["1 node dist/cli.js serve", "2 node dist/cli.js serve"]); } catch { threw = true; }
  assert.ok(threw, "duplicate live service did not fail");
  const steps = startSteps(['{"message":"engine start step","meta":{"step":"discord subscribed","sinceStartMs":5}}', "NOTICE x", '{"message":"discord rest rate limited, waiting","meta":{"waitMs":28000}}'].join("\n"));
  assert.equal(steps, "LIVE_RESTART_STEPS discord-subscribed=5 discordRateLimitWaits=1 waitedMs=28000");
  assertStopped(null);
  assertStopped("Z");
  threw = false;
  try { assertStopped("R"); } catch { threw = true; }
  assert.ok(threw, "running live service did not fail");
  const died = healthReady(1, process.argv[1], function() { return false; });
  const hung = healthReady(1, process.argv[1], function() { return true; }, 20);
  return Promise.all([assert.rejects(died, /exited before health answered/), assert.rejects(hung, /did not answer in 20 ms/)]).then(function() { console.log("LIVE_RESTART_SELF_TEST_PASS"); });
}

if (process.argv.includes("--self-test")) await selfTest();
else {
  const config = loadConfigFromEnvFile();
  const restartLock = config.bridgeStateDir + "/restart.lock";
  takeLock(restartLock, { what: "live-restart" });
  process.on("exit", function() { dropLock(restartLock); });
  const oldLines = serviceLines();
  const before = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health", { signal: AbortSignal.timeout(2000) }).then(function(response) { return response.json(); }, function() { return null; });
  console.log(restartNotice(before));
  for (const line of oldLines) {
    const oldPid = Number(line.trim().split(/\s+/)[0]);
    await stopByPid(oldPid, config.healthPort);
  }
  assert.equal(serviceLines().length, 0, "live services did not stop");
  const answeredAfter = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health", { signal: AbortSignal.timeout(1000) }).then(function(response) { return response.status; }, function() { return 0; });
  assert.notEqual(answeredAfter, 200, "live service health still answers after stop");
  const scratch = scratchRoot();
  const logDir = join(scratch, "zellous-discord");
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, "live-service-current.log");
  if (existsSync(logPath)) renameSync(logPath, join(logDir, "live-service-previous.log"));
  const logFd = openSync(logPath, "w", 0o600);
  const child = spawn(process.execPath, ["dist/cli.js", "serve"], { env: { ...process.env }, stdio: ["ignore", logFd, logFd], detached: true });
  closeSync(logFd);
  child.unref();
  const started = Date.now();
  const health = await healthReady(config.healthPort, logPath, function() { return child.exitCode === null && child.signalCode === null; });
  const readyMs = Date.now() - started;
  console.log("LIVE_RESTART_READY_MS " + String(readyMs));
  console.log(redactText(startSteps(readFileSync(logPath, "utf8"))));
  if (readyMs > SLOW_READY_MS) {
    const kept = join(logDir, "live-restart-slow-" + new Date().toISOString().replace(/[:.]/g, "") + ".log");
    copyFileSync(logPath, kept);
    console.log("LIVE_RESTART_SLOW log kept at " + kept);
  }
  const newPid = assertOneService(serviceLines());
  assert.equal(newPid, child.pid, "live service PID mismatch");
  assert.equal(findSecretPattern(JSON.stringify(health)), null, "secret value in health");
  console.log("LIVE_RESTART_PASS stopped=" + String(oldLines.length) + " newPid=" + String(newPid) + " health=" + health.status + " channelListReads=" + String(health.startup?.channelListReads));
}
