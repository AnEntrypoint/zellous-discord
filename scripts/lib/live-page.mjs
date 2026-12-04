import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const FAILURE_FILE = "data/live-page-failure.json";
export const RUN_FILE = "data/browser-run.json";

function read(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function save(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

export function recordFailure(source, reason, pin, path = FAILURE_FILE) {
  save(path, { source, reason: String(reason).slice(0, 400), pin, at: new Date().toISOString() });
}

export function clearFailure(source, path = FAILURE_FILE) {
  if (read(path)?.source === source) rmSync(path, { force: true });
}

export function readFailure(pinned, path = FAILURE_FILE) {
  const failure = read(path);
  return failure && failure.pin === pinned ? failure : null;
}

export function recordRun(outcome, cause, path = RUN_FILE) {
  save(path, { outcome, cause, at: Date.now() });
}

export function harnessCause(since, path = RUN_FILE) {
  const run = read(path);
  return run && run.at >= since && run.outcome === "harness" ? run.cause : null;
}
