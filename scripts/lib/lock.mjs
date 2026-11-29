import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

export function lockActive(path, maxAgeMs, now = Date.now(), alive = pidAlive) {
  if (!existsSync(path)) return false;
  try {
    const lock = JSON.parse(readFileSync(path, "utf8"));
    return now - statSync(path).mtimeMs < maxAgeMs && alive(Number(lock.pid));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export function takeLock(path, info) {
  writeFileSync(path, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), ...info }), { mode: 0o600 });
}

export function dropLock(path) {
  rmSync(path, { force: true });
}
