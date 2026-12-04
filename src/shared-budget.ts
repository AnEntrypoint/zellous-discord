import { appendFileSync, closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BUDGET_FILE = join(process.env.ZDB_SHARED_TMP || tmpdir(), "zdb-relay-publish-window.log");

export class SharedBudget {
  constructor(readonly path: string = process.env.RELAY_BUDGET_FILE ?? DEFAULT_BUDGET_FILE, readonly limit = 100, private readonly windowMs = 60000, private readonly now: () => number = () => Date.now()) {}

  private recent(): number[] {
    if (!existsSync(this.path)) return [];
    const cutoff = this.now() - this.windowMs;
    return readFileSync(this.path, "utf8").split(String.fromCharCode(10)).map(Number).filter((at) => Number.isFinite(at) && at > cutoff);
  }

  lockTimeouts = 0;

  private withLock<T>(work: () => T): T {
    const lock = this.path + ".lock";
    const deadline = Date.now() + 1500;
    let fd = -1;
    for (;;) {
      try { fd = openSync(lock, "wx", 0o600); break; } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return work();
        try { if (Date.now() - statSync(lock).mtimeMs > 2000) unlinkSync(lock); } catch { continue; }
        if (Date.now() > deadline) { this.lockTimeouts += 1; return work(); }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
      }
    }
    try { return work(); } finally {
      closeSync(fd);
      try { unlinkSync(lock); } catch { void 0; }
    }
  }

  tryRecord(count = 1): boolean {
    return this.withLock(() => {
      if (this.limit - this.used() < count) return false;
      this.record(count);
      return true;
    });
  }

  used(): number {
    return this.recent().length;
  }

  room(): number {
    return Math.max(0, this.limit - this.used());
  }

  record(count = 1): void {
    const at = this.now();
    appendFileSync(this.path, (String(at) + String.fromCharCode(10)).repeat(count), { mode: 0o600 });
    if (statSync(this.path).size > 16384) this.prune();
  }

  private prune(): void {
    const keep = this.recent();
    const temp = this.path + ".tmp" + String(process.pid);
    writeFileSync(temp, keep.map(String).join(String.fromCharCode(10)) + String.fromCharCode(10), { mode: 0o600 });
    renameSync(temp, this.path);
  }

  waitMs(count: number): number {
    const cutoff = this.now() - this.windowMs;
    const times = this.recent();
    const over = times.length + count - this.limit;
    if (over <= 0) return 0;
    const releasing = times[Math.min(times.length - 1, over - 1)];
    return Math.max(250, releasing - cutoff + 50);
  }

  async acquire(count: number, maxWaitMs = 180000): Promise<number> {
    const begin = this.now();
    for (;;) {
      if (this.tryRecord(count)) return this.now() - begin;
      const wait = Math.max(250, this.waitMs(count));
      if (this.now() - begin + wait > maxWaitMs) throw new Error("the shared relay publish budget did not free up within " + String(maxWaitMs) + " ms");
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 5000)));
    }
  }
}
