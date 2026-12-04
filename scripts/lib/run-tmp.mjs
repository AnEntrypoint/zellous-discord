import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TOOL_CACHES = [/^tsx-\d+$/, /^node-compile-cache$/];

export function runInTmp(command, args, options = {}) {
  const shared = process.env.ZDB_SHARED_TMP || tmpdir();
  const dir = mkdtempSync(join(tmpdir(), "zdb-run-"));
  try {
    const child = spawnSync(command, args, { stdio: "inherit", ...options, env: { ...(options.env ?? process.env), TMPDIR: dir, ZDB_SHARED_TMP: shared } });
    const left = readdirSync(dir).filter((name) => !TOOL_CACHES.some((cache) => cache.test(name))).sort();
    const status = child.error ? 1 : child.status ?? 1;
    return { status, left, error: child.error ?? (child.signal ? new Error("killed by " + child.signal) : null) };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function leftoverMessage(name, left) {
  return "TMP_LEFTOVER " + name + " left " + left.length + " entries behind: " + left.slice(0, 8).join(" ");
}
