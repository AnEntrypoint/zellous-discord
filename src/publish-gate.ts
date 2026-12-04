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
  deletionDepth: number;
  deletionsSent: number;
  cancelled: number;
  maxDeletionWaitMs: number;
}

const DELETION_KIND = 5;
const RETRACTED_CAP = 10000;
const SERVED_CAP = 5000;

function shared(entry: Entry): boolean {
  return !isEphemeral(entry.event.kind) && !isVoiceSignal(entry.event);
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
  private readonly deletions: Entry[] = [];
  private readonly retracted = new Set<string>();
  private deletionWentLast = false;
  private readonly served = new Map<string, number>();
  private turn = 0;
  private deletionsSent = 0;
  private cancelled = 0;
  private maxDeletionWaitMs = 0;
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

  private fairIndex(): number {
    if (this.queue.length === 0 || !shared(this.queue[0])) return 0;
    let best = 0;
    let oldest = Number.POSITIVE_INFINITY;
    for (let index = 0; index < this.queue.length; index += 1) {
      if (!shared(this.queue[index])) continue;
      const turn = this.served.get(this.queue[index].event.pubkey) ?? 0;
      if (turn < oldest) { best = index; oldest = turn; }
    }
    return best;
  }

  private busiestIndex(): number {
    const counts = new Map<string, number>();
    for (const entry of this.queue) if (shared(entry)) counts.set(entry.event.pubkey, (counts.get(entry.event.pubkey) ?? 0) + 1);
    const most = Math.max(0, ...counts.values());
    return this.queue.findIndex((entry) => shared(entry) && counts.get(entry.event.pubkey) === most);
  }

  private dropOldest(): void {
    let index = this.queue.findIndex((entry) => isEphemeral(entry.event.kind));
    if (index < 0) index = this.busiestIndex();
    if (index < 0 && this.queue.length > 0) index = 0;
    const [dropped] = index < 0 ? this.deletions.splice(0, 1) : this.queue.splice(index, 1);
    this.droppedOverflow += 1;
    this.onDrop("overflow", dropped.event);
  }

  private retract(deletion: Event): void {
    for (const tag of deletion.tags) {
      if (tag[0] !== "e" || !tag[1]) continue;
      this.retracted.add(deletion.pubkey + ":" + tag[1]);
      if (this.retracted.size > RETRACTED_CAP) this.retracted.delete(this.retracted.values().next().value as string);
    }
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      if (!this.retracted.has(this.queue[index].event.pubkey + ":" + this.queue[index].event.id)) continue;
      this.queue.splice(index, 1);
      this.cancelled += 1;
    }
  }

  private nextQueue(): Entry[] {
    if (this.queue.length > 0 && isVoiceSignal(this.queue[0].event)) return this.queue;
    if (this.deletions.length === 0) return this.queue;
    return this.queue.length === 0 || !this.deletionWentLast ? this.deletions : this.queue;
  }

  private release(from: Entry[], at: number, now: number): void {
    const entry = from.splice(at, 1)[0];
    if (shared(entry)) {
      this.served.delete(entry.event.pubkey);
      this.served.set(entry.event.pubkey, ++this.turn);
      if (this.served.size > SERVED_CAP) this.served.delete(this.served.keys().next().value as string);
    }
    this.took();
    this.sent += 1;
    if (from === this.deletions) {
      this.deletionsSent += 1;
      this.deletionWentLast = true;
      this.maxDeletionWaitMs = Math.max(this.maxDeletionWaitMs, now - entry.queuedAt);
    } else {
      if (!isVoiceSignal(entry.event)) this.deletionWentLast = false;
      this.maxWaitMs = Math.max(this.maxWaitMs, now - entry.queuedAt);
    }
    entry.send(entry.event);
  }

  private full(): boolean {
    return this.queue.length + this.deletions.length > this.options.maxQueue;
  }

  submit(event: Event, send: (event: Event) => unknown): boolean {
    this.refill();
    if (this.retracted.has(event.pubkey + ":" + event.id)) {
      this.cancelled += 1;
      return true;
    }
    if (event.kind === DELETION_KIND) {
      this.retract(event);
      this.deletions.push({ event, send, queuedAt: this.options.now(), key: null });
      this.drain();
      if (this.deletions.some((entry) => entry.event === event)) this.queued += 1;
      while (this.full()) this.dropOldest();
      return true;
    }
    const urgent = isVoiceSignal(event);
    const ephemeral = isEphemeral(event.kind);
    const clear = urgent ? !this.queue.some((entry) => isVoiceSignal(entry.event)) : this.deletions.length === 0 && (ephemeral ? this.queue.length === 0 : this.queue.every((entry) => isEphemeral(entry.event.kind)));
    if (clear && this.canSend(event.kind)) {
      this.took();
      this.sent += 1;
      if (shared({ event, send, queuedAt: 0, key: null })) this.served.set(event.pubkey, ++this.turn);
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
    while (this.full()) this.dropOldest();
    this.schedule();
    return true;
  }

  private schedule(): void {
    if (this.timer || this.queue.length + this.deletions.length === 0) return;
    this.refill();
    const need = this.need(this.nextQueue()[0].event.kind);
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
    for (let from = this.nextQueue(); from.length > 0; from = this.nextQueue()) {
      const at = from === this.queue ? this.fairIndex() : 0;
      if (!this.canSend(from[at].event.kind)) break;
      this.release(from, at, now);
    }
    this.schedule();
  }

  stats(): GateStats {
    this.refill();
    return { tokens: Math.floor(this.tokens * 10) / 10, depth: this.queue.length + this.deletions.length, deletionDepth: this.deletions.length, deletionsSent: this.deletionsSent, cancelled: this.cancelled, maxDeletionWaitMs: this.maxDeletionWaitMs, sent: this.sent, queued: this.queued, coalesced: this.coalesced, droppedOverflow: this.droppedOverflow, droppedStale: this.droppedStale, maxWaitMs: this.maxWaitMs, sharedBlocked: this.sharedBlocked };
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
      { name: "publish.deletion_queue_depth", value: stats.deletionDepth, kind: "gauge" },
      { name: "publish.deletion_max_wait_ms", value: stats.maxDeletionWaitMs, kind: "gauge" },
      { name: "publish.deletions_sent", value: stats.deletionsSent, kind: "counter" },
      { name: "publish.cancelled_by_deletion", value: stats.cancelled, kind: "counter" },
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
