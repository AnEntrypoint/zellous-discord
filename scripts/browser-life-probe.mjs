import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { playwriter } from "./playwriter.mjs";

const totalMs = Number(process.env.BROWSER_PROBE_MS || 450000);
const stepMs = 20000;
const identity = "/config/.gm/browser-identity";
const started = Date.now();
const age = () => Math.round((Date.now() - started) / 1000);

function leaseFiles(directory, depth = 0, found = []) {
  if (depth > 5 || !existsSync(directory)) return found;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "profile") continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) leaseFiles(path, depth + 1, found);
    else if (entry.name.endsWith(".json")) found.push(path);
  }
  return found;
}

function sample() {
  const leases = leaseFiles(identity).map((path) => { try { return path.slice(identity.length + 1) + " " + readFileSync(path, "utf8").replace(/\s+/g, " ").slice(0, 400); } catch { return path + " unreadable"; } });
  const browsers = execFileSync("ps", ["-eo", "pid,etimes,args"], { encoding: "utf8" }).split("\n").filter((line) => line.includes("browser-lease/session/profile") && !line.includes("--type=")).map((line) => line.trim().split(/\s+/).slice(0, 2).join(":"));
  console.log("BROWSER_PROBE_SAMPLE age=" + String(age()) + "s browsers=" + (browsers.join(",") || "none") + " leases=" + (leases.join(" | ") || "none"));
}

const timer = setInterval(sample, 30000);
const body = ["wait=" + String(stepMs), "eval=JSON.stringify({href:location.href,app:Boolean(window.__zellous)})"].join("\n");
try {
  const run = await playwriter(...Array.from({ length: Math.ceil(totalMs / stepMs) }, () => body));
  console.log("BROWSER_PROBE_PASS the browser answered " + String(run.evalValues.length) + " evals over " + String(age()) + "s");
} catch (error) {
  console.log("BROWSER_PROBE_FAIL after " + String(age()) + "s: " + String(error.message).slice(0, 2500));
  process.exitCode = 1;
} finally {
  clearInterval(timer);
}
