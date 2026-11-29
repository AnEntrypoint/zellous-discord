import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { redactText } from "../dist/redaction.js";
import { tolerate } from "./lib/env.mjs";

const port = 8791;
const child = spawn(process.execPath, ["dist/cli.js", "serve"], {
  env: { ...process.env, ZDBRIDGE_PROBE: "1", ZDBRIDGE_PROBE_FAULT: "error-log", ALERT_TICK_MS: "1000", HEALTH_PORT: String(port), ZDBRIDGE_READ_ONLY: "1", VOICE_JOINS: "false", VOICE_PROBE_HZ: "0", VOICE_TEST_TONE_HZ: "0" },
  stdio: ["ignore", "pipe", "pipe"]
});
let output = "";
child.stdout.on("data", function(chunk) { output += chunk.toString(); });
child.stderr.on("data", function(chunk) { output += chunk.toString(); });
process.on("exit", function() { tolerate(function() { if (child.exitCode === null) child.kill("SIGKILL"); }); });

async function health() {
  const response = await fetch("http://127.0.0.1:" + String(port) + "/health", { signal: AbortSignal.timeout(2000) }).catch(function() { return null; });
  return response ? await response.json() : null;
}

try {
  let firing = null;
  for (let attempt = 0; attempt < 60 && !firing; attempt += 1) {
    await new Promise(function(resolve) { setTimeout(resolve, 1000); });
    const current = await health();
    if (current && current.alerts && current.alerts.includes("log_errors")) firing = current;
  }
  assert.ok(firing, "the injected error never opened the log_errors alert; output: " + redactText(output).slice(-600));
  const metrics = await (await fetch("http://127.0.0.1:" + String(port) + "/metrics", { signal: AbortSignal.timeout(5000) })).text();
  assert.match(metrics, /zdb_alert_log_errors 1/);
  assert.match(metrics, /zdb_alerts_firing 1/);
  assert.match(metrics, /zdb_log_error_total 1\n/, "the alert transition must not feed the error counter");
  const check = spawnSync(process.execPath, ["dist/cli.js", "alerts"], { env: { ...process.env, HEALTH_PORT: String(port) }, encoding: "utf8", timeout: 30000 });
  assert.equal(check.status, 1, "alerts:check must exit 1 while an alert fires");
  const lines = output.split(String.fromCharCode(10)).filter(function(line) { return line.includes("alert firing"); });
  assert.equal(lines.length, 1, "alert firing must be logged once");
  const record = JSON.parse(lines[0]);
  assert.equal(record.level, "warn");
  assert.equal(record.meta.alert, "log_errors");
  assert.equal(record.meta.severity, "error");
  console.log("ALERT_PROBE_PASS alert=log_errors status=" + String(firing.status) + " firingLogged=1 errorCounter=1 alertsCheckExit=1");
} finally {
  tolerate(function() { child.kill("SIGTERM"); });
}
