import { chmodSync, closeSync, existsSync, fchmodSync, fstatSync, openSync, renameSync, writeFileSync, writeSync } from "node:fs";

export function appendBounded(path: string, line: string, maxBytes: number): void {
  const fd = openSync(path, "a", 0o600);
  try {
    fchmodSync(fd, 0o600);
    if (fstatSync(fd).size + Buffer.byteLength(line) > maxBytes) {
      closeSync(fd);
      renameSync(path, path + ".1");
      const next = openSync(path, "a", 0o600);
      try { writeSync(next, line); } finally { closeSync(next); }
      return;
    }
    writeSync(fd, line);
  } finally {
    try { closeSync(fd); } catch { return; }
  }
}

export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  const temp = path + ".tmp";
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, path);
}

export function restrictMode(path: string, mode = 0o600): void {
  if (existsSync(path)) chmodSync(path, mode);
}
