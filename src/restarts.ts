import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./state-files.js";

export interface RestartRecord {
  count: number;
  lastStartAt: string | null;
}

export function recordStart(stateDir: string, now: Date = new Date()): RestartRecord {
  const path = join(stateDir, "restart-count.json");
  let count = 0;
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as { count?: unknown };
      if (typeof parsed.count === "number" && Number.isFinite(parsed.count) && parsed.count >= 0) count = Math.floor(parsed.count);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const record = { count: count + 1, lastStartAt: now.toISOString() };
  writeFileAtomic(path, JSON.stringify(record));
  return record;
}
