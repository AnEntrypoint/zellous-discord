import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BUDGET_FILE = join(tmpdir(), "zdb-relay-publish-window.log");

export class SharedBudget {
  constructor(readonly path: string = process.env.RELAY_BUDGET_FILE ?? DEFAULT_BUDGET_FILE, readonly limit = 100, private readonly windowMs = 60000, private readonly now: () => number = () => Date.now()) {}

  private recent(): number[] {
    if (!existsSync(this.path)) return [];
    const cutoff = this.now() - this.windowMs;
    return readFileSync(this.path, "utf8").split(String.fromCharCode(10)).map(Number).filter((at) => Number.isFinite(at) && at > cutoff);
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
      const wait = this.waitMs(count);
      if (wait === 0) { this.record(count); return this.now() - begin; }
      if (this.now() - begin + wait > maxWaitMs) throw new Error("the shared relay publish budget did not free up within " + String(maxWaitMs) + " ms");
      await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 5000)));
    }
  }
}
