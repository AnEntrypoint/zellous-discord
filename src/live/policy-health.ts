import type { Event, Filter } from "nostr-tools";
import { policy } from "wireweave";

export type PolicyHealthState = "full" | "reduced" | "closed";

const PROBE_WAIT_MS = 8000;
const FIRST_READ_WAIT_MS = 3000;
const FIRST_READ_WAIT_MAX_MS = 24000;
const FIRST_READ_RETRY_MS = 1000;

export interface PolicyHealthPorts {
  serverId: string;
  relays: number;
  pool: {
    subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void): unknown;
    unsubscribe(id: string): unknown;
  };
  read(event: Event): void;
  good(): void;
  now?: () => number;
  waitMs?: number;
  retryMs?: number;
}

export class PolicyHealth {
  private lastGoodRead: number | null = null;
  private answered = 0;
  private serial = 0;
  private timer: NodeJS.Timeout | null = null;
  private retry: NodeJS.Timeout | null = null;
  private finish: (() => void) | null = null;
  private readonly now: () => number;
  reads = 0;
  failedReads = 0;
  private startedAt: number | null = null;
  private firstReadAfterMs: number | null = null;
  private readonly unreadAnswers: number[] = [];

  constructor(private readonly ports: PolicyHealthPorts) {
    this.now = ports.now ?? Date.now;
  }

  start(): void {
    this.startedAt = this.now();
    this.probe();
    this.timer = setInterval(() => { this.probe(); }, policy.PROBE_MS);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.finish?.();
    if (this.retry) clearTimeout(this.retry);
  }

  state(): PolicyHealthState {
    return policy.health({ lastGoodRead: this.lastGoodRead, now: this.now() });
  }

  hasRead(): boolean {
    return this.lastGoodRead !== null;
  }

  goodAsOf(): number | null {
    return this.state() === "full" ? null : Math.floor((this.lastGoodRead ?? 0) / 1000);
  }

  needed(): number {
    return policy.quorum(this.ports.relays);
  }

  probe(): void {
    this.finish?.();
    if (this.retry) clearTimeout(this.retry);
    this.serial += 1;
    const id = "zdb-policy-read-" + String(this.serial);
    const began = this.now();
    const seen = new Set<string>();
    let open = true;
    const settle = (): void => {
      if (!open) return;
      open = false;
      clearTimeout(deadline);
      this.finish = null;
      this.ports.pool.unsubscribe(id);
      this.answered = seen.size;
      if (seen.size < this.needed()) {
        this.failedReads += 1;
        if (this.lastGoodRead === null) this.unreadAnswers.push(seen.size);
        if (this.lastGoodRead === null && this.timer) { this.retry = setTimeout(() => { this.probe(); }, this.ports.retryMs ?? FIRST_READ_RETRY_MS); this.retry.unref(); }
        return;
      }
      this.reads += 1;
      if (this.lastGoodRead === null && this.startedAt !== null) this.firstReadAfterMs = this.now() - this.startedAt;
      this.lastGoodRead = began;
      this.ports.good();
    };
    const deadline = setTimeout(settle, this.ports.waitMs ?? (this.lastGoodRead === null ? Math.min(FIRST_READ_WAIT_MAX_MS, FIRST_READ_WAIT_MS * 2 ** this.unreadAnswers.length) : PROBE_WAIT_MS));
    deadline.unref();
    this.finish = settle;
    this.ports.pool.subscribe(id, policy.filters({ server: this.ports.serverId }) as Filter[], (event) => { this.ports.read(event); }, (url) => {
      seen.add(String(url));
      if (seen.size >= this.ports.relays) settle();
    });
  }

  report(): { health: PolicyHealthState; lastGoodReadAgeSeconds: number | null; relaysAnswered: number; relaysNeeded: number; relays: number; firstReadAfterMs: number | null; answeredBeforeFirstRead: number[] } {
    return { firstReadAfterMs: this.firstReadAfterMs, answeredBeforeFirstRead: this.unreadAnswers.slice(0, 20), health: this.state(), lastGoodReadAgeSeconds: this.lastGoodRead === null ? null : Math.round((this.now() - this.lastGoodRead) / 1000), relaysAnswered: this.answered, relaysNeeded: this.needed(), relays: this.ports.relays };
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "bridge.policy_health", value: { full: 2, reduced: 1, closed: 0 }[this.state()], kind: "gauge" },
      { name: "bridge.policy_read_closed", value: this.state() === "closed" ? 1 : 0, kind: "gauge" },
      { name: "bridge.policy_read_answered", value: this.answered, kind: "gauge" },
      { name: "bridge.policy_reads_failed", value: this.failedReads, kind: "counter" }
    ];
  }
}
