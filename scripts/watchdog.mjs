import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { decide, DEFAULT_WATCHDOG, emptyWatchdogState } from "../dist/watchdog.js";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { servicePids } from "./lib/env.mjs";

const WINDOW_LOCK_MAX_AGE_MS = 45 * 60 * 1000;

function option(name, fallback) {
  const found = process.argv.find(function(item) { return item.startsWith("--" + name + "="); });
  return found ? found.slice(name.length + 3) : fallback;
}

export function windowActive(lockPath, now, alive) {
  if (!existsSync(lockPath)) return false;
  try {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    return now - statSync(lockPath).mtimeMs < WINDOW_LOCK_MAX_AGE_MS && alive(Number(lock.pid));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

function selfTest() {
  const must = function(condition, message) { if (!condition) throw new Error(message); };
  must(windowActive("/nonexistent/lock", Date.now(), function() { return true; }) === false, "missing lock must not be active");
  console.log("WATCHDOG_SELF_TEST_PASS cases=1");
}

async function main() {
  const config = loadConfigFromEnvFile();
  const port = Number(option("port", String(config.healthPort)));
  const statePath = option("state-file", config.bridgeStateDir + "/watchdog.json");
  const lockPath = option("window-lock", config.bridgeStateDir + "/window.lock");
  const logPath = option("log", "/config/logs/zdb-watchdog.log");
  const restartArgv = JSON.parse(option("restart-argv", JSON.stringify([process.execPath, "scripts/live-restart.mjs"])));
  const thresholds = { ...DEFAULT_WATCHDOG, failuresBeforeRestart: Number(option("failures", String(DEFAULT_WATCHDOG.failuresBeforeRestart))), minRestartGapMs: Number(option("min-gap-ms", String(DEFAULT_WATCHDOG.minRestartGapMs))) };
  const dryRun = process.argv.includes("--dry-run");
  const now = Date.now();
  let previous = emptyWatchdogState();
  if (existsSync(statePath)) {
    try { previous = { ...previous, ...JSON.parse(readFileSync(statePath, "utf8")) }; } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  const ready = await fetch("http://127.0.0.1:" + String(port) + "/ready", { signal: AbortSignal.timeout(4000) }).then(function(response) { return response.status; }, function() { return 0; });
  const processes = option("count-processes", "yes") === "no" ? (ready === 200 ? 1 : 0) : servicePids().length;
  const decision = decide(previous, { processes, ready, windowActive: windowActive(lockPath, now, pidAlive) }, now, thresholds);
  const record = { at: new Date(now).toISOString(), processes, ready, action: decision.action, reason: decision.reason, failures: decision.state.failures, restartsLastHour: decision.state.restarts.length };
  if (!dryRun) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(decision.state), { mode: 0o600 });
  }
  if (decision.action === "restart" && !dryRun) {
    const result = spawnSync(restartArgv[0], restartArgv.slice(1), { encoding: "utf8", timeout: 180000 });
    record.restartExit = result.status;
    record.restartTail = String(result.stdout ?? "").trim().split(String.fromCharCode(10)).slice(-2).join(" | ").slice(0, 300);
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
