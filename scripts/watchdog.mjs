import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { decide, DEFAULT_WATCHDOG, emptyWatchdogState } from "../dist/watchdog.js";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { servicePids } from "./lib/env.mjs";
import { lockActive } from "./lib/lock.mjs";

const WINDOW_LOCK_MAX_AGE_MS = 45 * 60 * 1000;
const RESTART_LOCK_MAX_AGE_MS = 10 * 60 * 1000;

function option(name, fallback) {
  const found = process.argv.find(function(item) { return item.startsWith("--" + name + "="); });
  return found ? found.slice(name.length + 3) : fallback;
}

function selfTest() {
  const must = function(condition, message) { if (!condition) throw new Error(message); };
  must(lockActive("/nonexistent/lock", WINDOW_LOCK_MAX_AGE_MS) === false, "missing lock must not be active");
  console.log("WATCHDOG_SELF_TEST_PASS cases=1");
}

async function main() {
  const config = loadConfigFromEnvFile();
  const port = Number(option("port", String(config.healthPort)));
  const statePath = option("state-file", config.bridgeStateDir + "/watchdog.json");
  const lockPath = option("window-lock", config.bridgeStateDir + "/window.lock");
  const restartLockPath = option("restart-lock", config.bridgeStateDir + "/restart.lock");
  const alertLogPath = option("alert-log", "/config/logs/zdb-watchdog-alert.log");
  const logPath = option("log", "/config/logs/zdb-watchdog.log");
  const restartArgv = JSON.parse(option("restart-argv", JSON.stringify([process.execPath, "scripts/live-restart.mjs"])));
  const thresholds = { ...DEFAULT_WATCHDOG, failuresBeforeRestart: Number(option("failures", String(DEFAULT_WATCHDOG.failuresBeforeRestart))), baseGapMs: Number(option("base-gap-ms", String(DEFAULT_WATCHDOG.baseGapMs))) };
  const dryRun = process.argv.includes("--dry-run");
  const now = Date.now();
  let previous = emptyWatchdogState();
  if (existsSync(statePath)) {
    try { previous = { ...previous, ...JSON.parse(readFileSync(statePath, "utf8")) }; } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const ready = await fetch("http://127.0.0.1:" + String(port) + "/ready", { signal: AbortSignal.timeout(4000) }).then(function(response) { return response.status; }, function() { return 0; });
  const processes = option("count-processes", "yes") === "no" ? (ready === 200 ? 1 : 0) : servicePids().length;
  const decision = decide(previous, { processes, ready, busy: lockActive(lockPath, WINDOW_LOCK_MAX_AGE_MS, now) || lockActive(restartLockPath, RESTART_LOCK_MAX_AGE_MS, now) }, now, thresholds);
  const record = { at: new Date(now).toISOString(), processes, ready, action: decision.action, reason: decision.reason, failures: decision.state.failures, restartsLastHour: decision.state.restarts.length, nextGapMs: decision.nextGapMs, capHits: decision.state.capHits };
  if (!dryRun) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(decision.state), { mode: 0o600 });
  }
  if (decision.action === "restart" && !dryRun) {
    const result = spawnSync(restartArgv[0], restartArgv.slice(1), { encoding: "utf8", timeout: 180000 });
    record.restartExit = result.status;
    record.restartTail = String(result.stdout ?? "").trim().split(String.fromCharCode(10)).slice(-2).join(" | ").slice(0, 300);
  }
  if (decision.alert && !dryRun) {
    const alertLine = JSON.stringify({ level: "alert", event: "WATCHDOG_CIRCUIT_OPEN", at: record.at, reason: decision.reason, restartsLastHour: decision.state.restarts.length, maxPerHour: thresholds.maxRestartsPerHour, message: "the watchdog restarted the service the maximum number of times this hour and the service is still down or not ready; it will not restart again until the hour rolls over; manual intervention is required" });
    mkdirSync(dirname(alertLogPath), { recursive: true });
    appendFileSync(alertLogPath, alertLine + String.fromCharCode(10));
    console.error("WATCHDOG_ALERT " + alertLine);
  }
  if (decision.action !== "none" || previous.failures > 0 || dryRun) {
    const line = JSON.stringify(record);
    if (!dryRun) { mkdirSync(dirname(logPath), { recursive: true }); appendFileSync(logPath, line + String.fromCharCode(10)); }
    console.log("WATCHDOG " + line);
  } else console.log("WATCHDOG_OK");
  process.exitCode = decision.action === "circuit-open" || decision.action === "conflict" ? 1 : 0;
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
