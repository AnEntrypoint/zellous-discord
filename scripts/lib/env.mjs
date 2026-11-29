import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";

export function scratchRoot() {
  if (process.env.HYPERAGENT_SCRATCH) return process.env.HYPERAGENT_SCRATCH;
  return existsSync("/config/workspace/tmp") ? "/config/workspace/tmp" : tmpdir();
}

export function tolerate(operation) {
  try { return operation(); } catch { return null; }
}

export function serviceLines() {
  return execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8", timeout: 10000 }).split(String.fromCharCode(10)).filter(function(line) { return line.indexOf("dist/cli.js serve") >= 0; });
}

export function servicePids() {
  return serviceLines().map(function(line) { return Number(line.trim().split(/\s+/)[0]); }).filter(function(pid) { return pid > 0; });
}
