import type { Event } from "nostr-tools";
import type { MetricSample } from "./observability.js";
import type { SharedBudget } from "./shared-budget.js";

export interface GateOptions {
  burst: number;
  perMinute: number;
  maxQueue: number;
  ephemeralReserve: number;
  ephemeralTtlMs: number;
  regularTtlMs: number;
  now: () => number;
}

interface Entry {
  event: Event;
  send: (event: Event) => unknown;
  queuedAt: number;
  key: string | null;
}

export interface GateStats {
  tokens: number;
  depth: number;
  sent: number;
  queued: number;
  coalesced: number;
  droppedOverflow: number;
  droppedStale: number;
  maxWaitMs: number;
  sharedBlocked: number;
}

export interface PublishablePool {
  publish(event: Event): unknown;
  budget?: unknown;
}

export const DEFAULT_GATE: GateOptions = { burst: 30, perMinute: 84, maxQueue: 1000, ephemeralReserve: 10, ephemeralTtlMs: 5000, regularTtlMs: 600000, now: () => Date.now() };

export function isEphemeral(kind: number): boolean {
  return kind >= 20000 && kind < 30000;
}

export function replaceableKey(event: Event): string | null {
  const kind = event.kind;
  if (kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000)) return String(kind) + ":" + event.pubkey;
  if (kind >= 30000 && kind < 40000) return String(kind) + ":" + event.pubkey + ":" + String(event.tags.find((tag) => tag[0] === "d")?.[1] ?? "");
  if (kind === 20043) return "20043:" + event.pubkey + ":" + String(event.tags.find((tag) => tag[0] === "r")?.[1] ?? "") + ":" + String(event.tags.find((tag) => tag[0] === "u")?.[1] ?? "");
  return null;
}

export function isVoiceSignal(event: Event): boolean {
  if (event.kind !== 30078) return false;
  const d = String(event.tags.find((tag) => tag[0] === "d")?.[1] ?? "");
  return d.startsWith("zellous-rtc:") || d.startsWith("zellous-voice:");
}

export class PublishGate {
  private options: GateOptions;
  private shared: SharedBudget | null = null;
  private sharedBlocked = 0;
  private tokens: number;
  private last: number;
  private readonly queue: Entry[] = [];
  private timer: NodeJS.Timeout | null = null;
  private sent = 0;
  private queued = 0;
  private coalesced = 0;
  private droppedOverflow = 0;
  private droppedStale = 0;
  private maxWaitMs = 0;
  onDrop: (reason: "overflow" | "stale", event: Event) => void = () => undefined;

  constructor(options: Partial<GateOptions> = {}) {
    this.options = { ...DEFAULT_GATE, ...options };
    this.tokens = this.options.burst;
    this.last = this.options.now();
  }

  useShared(shared: SharedBudget | null): void {
    this.shared = shared;
  }

  private need(kind: number): number {
    return isEphemeral(kind) ? 1 + Math.min(this.options.ephemeralReserve, Math.floor(this.options.burst / 3)) : 1;
  }

  private canSend(kind: number): boolean {
    if (this.tokens < this.need(kind)) return false;
    if (this.shared && !this.shared.tryRecord(1)) { this.sharedBlocked += 1; return false; }
    return true;
  }

  private took(): void {
    this.tokens -= 1;
  }

  configure(options: Partial<GateOptions>): void {
    this.options = { ...this.options, ...options };
    this.tokens = Math.min(this.tokens, this.options.burst);
  }

  private refill(): void {
    const now = this.options.now();
    const elapsed = (now - this.last) / 1000;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.options.burst, this.tokens + elapsed * (this.options.perMinute / 60));
    this.last = now;
  }

  private dropOldest(): void {
    let index = this.queue.findIndex((entry) => isEphemeral(entry.event.kind));
    if (index < 0) index = this.queue.findIndex((entry) => !isVoiceSignal(entry.event));
    if (index < 0) index = 0;
    const [dropped] = this.queue.splice(index, 1);
    this.droppedOverflow += 1;
    this.onDrop("overflow", dropped.event);
  }

  submit(event: Event, send: (event: Event) => unknown): boolean {
    this.refill();
    const urgent = isVoiceSignal(event);
    const ephemeral = isEphemeral(event.kind);
    const clear = urgent ? !this.queue.some((entry) => isVoiceSignal(entry.event)) : ephemeral ? this.queue.length === 0 : this.queue.every((entry) => isEphemeral(entry.event.kind));
    if (clear && this.canSend(event.kind)) {
      this.took();
      this.sent += 1;
      send(event);
      return true;
    }
    const key = replaceableKey(event);
    if (key) {
      const existing = this.queue.find((entry) => entry.key === key);
      if (existing) {
        existing.event = event;
        existing.send = send;
        this.coalesced += 1;
        this.schedule();
        return true;
      }
    }
    const behind = urgent ? this.queue.findIndex((entry) => !isVoiceSignal(entry.event)) : ephemeral ? -1 : this.queue.findIndex((entry) => isEphemeral(entry.event.kind));
    this.queue.splice(behind < 0 ? this.queue.length : behind, 0, { event, send, queuedAt: this.options.now(), key });
    this.queued += 1;
    while (this.queue.length > this.options.maxQueue) this.dropOldest();
    this.schedule();
    return true;
  }

  private schedule(): void {
    if (this.timer || this.queue.length === 0) return;
    this.refill();
    const need = this.need(this.queue[0].event.kind);
    const tokenWait = this.tokens >= need ? 0 : Math.ceil(((need - this.tokens) / (this.options.perMinute / 60)) * 1000);
    const wait = tokenWait > 0 ? tokenWait : (this.shared && this.shared.room() < 1 ? 1000 : 0);
    this.timer = setTimeout(() => { this.timer = null; this.drain(); }, Math.max(20, wait));
    this.timer.unref();
  }

  drain(): void {
    this.refill();
    const now = this.options.now();
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const entry = this.queue[index];
      const ttl = isEphemeral(entry.event.kind) ? this.options.ephemeralTtlMs : this.options.regularTtlMs;
      if (now - entry.queuedAt > ttl) {
        this.queue.splice(index, 1);
        this.droppedStale += 1;
        this.onDrop("stale", entry.event);
      }
    }
    while (this.queue.length > 0 && this.canSend(this.queue[0].event.kind)) {
      const entry = this.queue.shift() as Entry;
      this.took();
      this.sent += 1;
      this.maxWaitMs = Math.max(this.maxWaitMs, now - entry.queuedAt);
      entry.send(entry.event);
    }
    this.schedule();
  }

  stats(): GateStats {
    this.refill();
    return { tokens: Math.floor(this.tokens * 10) / 10, depth: this.queue.length, sent: this.sent, queued: this.queued, coalesced: this.coalesced, droppedOverflow: this.droppedOverflow, droppedStale: this.droppedStale, maxWaitMs: this.maxWaitMs, sharedBlocked: this.sharedBlocked };
  }

  samples(): MetricSample[] {
    const stats = this.stats();
    return [
      { name: "publish.queue_depth", value: stats.depth, kind: "gauge" },
      { name: "publish.tokens", value: stats.tokens, kind: "gauge" },
      { name: "publish.max_wait_ms", value: stats.maxWaitMs, kind: "gauge" },
      { name: "publish.sent", value: stats.sent, kind: "counter" },
      { name: "publish.queued", value: stats.queued, kind: "counter" },
      { name: "publish.coalesced", value: stats.coalesced, kind: "counter" },
      { name: "publish.dropped_overflow", value: stats.droppedOverflow, kind: "counter" },
      { name: "publish.dropped_stale", value: stats.droppedStale, kind: "counter" },
      { name: "publish.shared_blocked", value: stats.sharedBlocked, kind: "counter" },
      { name: "publish.shared_used", value: this.shared ? this.shared.used() : 0, kind: "gauge" },
      { name: "publish.dropped", value: stats.droppedOverflow + stats.droppedStale, kind: "counter" }
    ];
  }

  attach(pool: PublishablePool): void {
    const original = pool.publish.bind(pool);
    pool.publish = (event: Event) => this.submit(event, original);
    pool.budget = null;
  }
}

export const publishGate = new PublishGate();
