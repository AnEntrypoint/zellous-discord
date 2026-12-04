import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Copy {
  discordId: string;
  zellousId: string;
  userId: string;
  place: string;
  at: number;
}

export const COPY_CAP = 50000;
export const COPY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const SLACK = 1000;

export class RemovalIndex {
  private readonly copies = new Map<string, Copy>();
  private lines = 0;

  constructor(private readonly path: string | null, private readonly now: () => number = Date.now, private readonly cap: number = COPY_CAP) {
    if (!path || !existsSync(path)) return;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line) continue;
      this.lines += 1;
      let entry: { a?: Copy; d?: string };
      try { entry = JSON.parse(line) as { a?: Copy; d?: string }; } catch { continue; }
      if (entry.a) this.keep(entry.a);
      else if (entry.d) this.copies.delete(entry.d);
    }
    this.trim();
    this.compact();
  }

  private keep(copy: Copy): void {
    this.copies.delete(copy.discordId);
    this.copies.set(copy.discordId, copy);
  }

  private trim(): void {
    const oldest = this.now() - COPY_TTL_MS;
    for (const [id, copy] of this.copies) {
      if (copy.at >= oldest && this.copies.size <= this.cap) break;
      this.copies.delete(id);
    }
  }

  private append(entry: { a?: Copy; d?: string }): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    this.lines += 1;
    if (this.lines > 2 * this.copies.size + SLACK) this.compact();
  }

  private compact(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = this.path + ".tmp";
    writeFileSync(temporary, [...this.copies.values()].map((copy) => JSON.stringify({ a: copy }) + "\n").join(""), { mode: 0o600 });
    renameSync(temporary, this.path);
    this.lines = this.copies.size;
  }

  add(copy: Copy): void {
    const stored: Copy = { discordId: copy.discordId, zellousId: copy.zellousId, userId: copy.userId, place: copy.place, at: copy.at };
    this.keep(stored);
    this.trim();
    this.append({ a: stored });
  }

  get(discordId: string): Copy | null {
    return this.copies.get(discordId) ?? null;
  }

  delete(discordId: string): void {
    if (this.copies.delete(discordId)) this.append({ d: discordId });
  }

  inPlace(place: string): string[] {
    return [...this.copies.values()].filter((copy) => copy.place === place).map((copy) => copy.discordId);
  }

  size(): number {
    return this.copies.size;
  }
}
