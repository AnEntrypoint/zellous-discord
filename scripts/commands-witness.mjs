import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { redactText, findSecretPattern } from "../dist/redaction.js";

const child = spawn(process.execPath, ["dist/cli.js", "serve"], {
  env: { ...process.env, ZDBRIDGE_PROBE: "1", ZDBRIDGE_PROBE_FAULT: "interaction", PROBE_INTERACTION_DELAY_MS: "25000", HEALTH_PORT: "8791", ZDBRIDGE_READ_ONLY: "1", VOICE_JOINS: "false", VOICE_PROBE_HZ: "0", VOICE_TEST_TONE_HZ: "0" },
  stdio: ["ignore", "pipe", "pipe"]
});
process.on("exit", function() { if (child.exitCode === null) child.kill("SIGKILL"); });
let output = "";
child.stdout.on("data", function(chunk) { output += chunk.toString(); });
child.stderr.on("data", function(chunk) { output += chunk.toString(); });

const replies = function() {
  return Object.fromEntries(output.split("\n").filter(function(line) { return line.includes("probe interaction reply"); }).map(function(line) { const meta = JSON.parse(line.slice(line.indexOf("{"))).meta; return [meta.name, meta.content]; }));
};
const deadline = Date.now() + 90000;
while (Object.keys(replies()).length < 2 && Date.now() < deadline && child.exitCode === null) await new Promise(function(resolve) { setTimeout(resolve, 1000); });
child.kill("SIGTERM");
const said = replies();
assert.equal(findSecretPattern(output), null);
assert.ok(said.radio && said.reports, "a command was not answered: " + redactText(output).slice(-1500));
assert.match(said.radio, /^(Station|A station|No station)/, "radio answered: " + said.radio);
assert.match(said.reports, /^(No open reports|[0-9]+ open report)/, "reports answered: " + said.reports);
console.log("COMMANDS_WITNESS_PASS radio=" + JSON.stringify(said.radio.slice(0, 160)) + " reports=" + JSON.stringify(said.reports.split("\n")[0]));
process.exit(0);
