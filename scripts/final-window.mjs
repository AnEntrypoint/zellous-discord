import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratchRoot } from "./lib/env.mjs";
import { readLivePin, runStartPin } from "./lib/live-pin.mjs";
import { leftoverMessage, runInTmp } from "./lib/run-tmp.mjs";
import { judgeWitness } from "./lib/live-page.mjs";
import { limited, windowEntries } from "./manifest.mjs";

const evidencePath = join(scratchRoot(), "zellous-discord", "discover-evidence.txt");
const part = process.argv.includes("--part=b") ? "b" : process.argv.includes("--part=offline") ? "offline" : "a";
const commands = windowEntries(part);

function checkEvidence() {
  const evidence = readFileSync(evidencePath, "utf8");
  for (const marker of ["DISCOVER_CARD_VISIBLE", "JOIN_OK", "CHANNELS_OK", "CHAT_OK", "SERVER_NAME_OK", "LOGO_OK", "VOICE_BRIDGE_OK"]) if (evidence.indexOf(marker) < 0) throw new Error("browser evidence incomplete: " + marker);
  if (evidence.includes("Discord Bridge")) throw new Error("stale browser server name");
  if (!evidence.includes("247420")) throw new Error("live guild name missing from browser evidence");
}

let code = 0;
let lockPath = null;
if (part === "b") {
  const { loadConfigFromEnvFile } = await import("../dist/config.js");
  lockPath = join(loadConfigFromEnvFile().bridgeStateDir, "window.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, part, at: new Date().toISOString() }), { mode: 0o600 });
}
if (part !== "offline") {
  try {
    const { loadConfigFromEnvFile } = await import("../dist/config.js");
    const start = await runStartPin(join(loadConfigFromEnvFile().bridgeStateDir, "window-pin.json"), part, execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 30000 }).trim(), readLivePin, Date.now());
    process.env.ZDB_LIVE_PIN_AT_START = start.pin;
    console.log("LIVE_PIN_AT_START " + start.pin + " read at " + new Date(start.at).toISOString());
  } catch (error) {
    console.log("LIVE_PIN_AT_START unread: " + String(error.message || error));
  }
}
const pinned = /LIVE_WIREWEAVE_PIN = "([0-9a-f]{40})"/.exec(readFileSync("src/config.ts", "utf8"))?.[1] ?? "";
let running = null;
function judge(failed) {
  if (!running) return;
  const said = judgeWitness(running.name, failed, running.since, pinned);
  if (said) console.log("LIVE_PAGE " + running.name + " " + said);
  running = null;
}
try {
  rmSync(evidencePath, { force: true });
  if (process.env.GATE_TREE) {
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 30000 }).trim();
    if (process.env.GATE_TREE !== head) throw new Error("gate tree differs from worktree");
  }
  for (const entry of commands) {
    console.log("WITNESS " + entry.command + " " + entry.commandArgs.join(" "));
    running = { name: entry.name, since: Date.now() };
    const limit = limited(entry);
    const result = runInTmp(limit.command, limit.args, { timeout: (limit.seconds + 60) * 1000 });
    if (result.status !== 0 || result.error) {
      if (entry.sweep) console.log("WITNESS_SWEEP " + entry.sweep + " exit=" + String(runInTmp("timeout", ["--kill-after=30", "600", "npm", "run", entry.sweep], { timeout: 660000 }).status));
      throw Object.assign(new Error("Command failed: " + entry.command + " " + entry.commandArgs.join(" ") + (result.status === 124 ? " stopped at its " + String(limit.seconds) + " s limit" : "") + (result.error ? " " + result.error.message : "")), { status: result.status || 1 });
    }
    if (result.left.length > 0) {
      console.log(leftoverMessage(entry.name, result.left));
      if (process.env.ZDB_TMP_REPORT_ONLY !== "1") throw new Error("temporary entries left behind by " + entry.name);
    }
    if (entry.browserEvidence) checkEvidence();
    judge(false);
  }
} catch (error) {
  code = typeof error.status === "number" ? error.status : 1;
  judge(true);
  console.error(String(error.message || error));
}
if (lockPath) rmSync(lockPath, { force: true });
console.log("WINDOW_" + part.toUpperCase() + "_DONE " + String(code));
console.log("LIVE_DONE " + String(code));
process.exitCode = code;
