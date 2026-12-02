import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CATCHUP_MAX_MS = 15 * 60 * 1000;
export const CATCHUP_OVERLAP_MS = 5000;
export const CATCHUP_PER_CHANNEL = 50;
const DISCORD_EPOCH = 1420070400000;

export function snowflakeAt(ms: number): string {
  return String(BigInt(Math.max(0, Math.floor(ms) - DISCORD_EPOCH)) << 22n);
}

export interface Missed {
  id: string;
}

export interface CatchUpPorts<T extends Missed> {
  channels(): Promise<string[]>;
  after(channelId: string, messageId: string): Promise<T[]>;
  known(messageId: string): boolean;
  deliver(message: T): Promise<void>;
  failed(channelId: string, message: string): void;
}

export class DowntimeCatchUp {
  recovered = 0;
  runs = 0;

  constructor(private readonly path: string, private readonly now: () => number = Date.now) {}

  lastAlive(): number | null {
    if (!existsSync(this.path)) return null;
    try {
      const at = Number((JSON.parse(readFileSync(this.path, "utf8")) as { at?: number }).at);
      return Number.isFinite(at) && at > 0 ? at : null;
    } catch { return null; }
  }

  mark(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = this.path + ".tmp";
    writeFileSync(temporary, JSON.stringify({ at: this.now() }), { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  async run<T extends Missed>(lastAlive: number | null, ports: CatchUpPorts<T>): Promise<number> {
    if (lastAlive === null) return 0;
    this.runs += 1;
    const after = snowflakeAt(Math.max(lastAlive - CATCHUP_OVERLAP_MS, this.now() - CATCHUP_MAX_MS));
    const missed: T[] = [];
    for (const channelId of await ports.channels()) {
      try { missed.push(...(await ports.after(channelId, after)).slice(-CATCHUP_PER_CHANNEL)); }
      catch (error) { ports.failed(channelId, error instanceof Error ? error.message : String(error)); }
    }
    missed.sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));
    let delivered = 0;
    for (const message of missed) {
      if (ports.known(message.id)) continue;
      await ports.deliver(message);
      delivered += 1;
    }
    this.recovered += delivered;
    return delivered;
  }
}
