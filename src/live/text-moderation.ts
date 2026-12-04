import type { Event, Filter } from "nostr-tools";
import { MODERATION_NAMESPACES, moderationFilters, VoiceModeration, type BlockReason, type MayModerate } from "../voice/moderation.js";
import type { MetricSample } from "../observability.js";

export const TEXT_MODERATION_WAIT_MS = 3000;
export const TEXT_ROLES_WAIT_MS = 8000;
const MAX_TARGETS = 300;
const BATCH_MS = 150;
const QUORUM_GRACE_MS = 1000;
const START_MS = 30000;
const SUBSCRIPTION = "zdb-text-moderation";
const PUBKEY = /^[0-9a-f]{64}$/;

export type ServerBar = "banned" | "timed-out" | null;

export interface TextModerationPorts {
  serverId: string;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose: (url?: string) => void): unknown;
  unsubscribe(id: string): unknown;
  connected(): number;
  quorum: number;
  graceMs?: number;
  mayModerate: MayModerate;
  staff(): string[];
  rolesKnown(): boolean;
  blocked(pubkey: string, route: string, reason: string): void;
  now?: () => number;
  waitMs?: number;
  rolesWaitMs?: number;
  subscription?: string;
  everyAction?: boolean;
  linked?: LinkedSource;
}

export interface LinkedSource {
  linked(pubkey: string): boolean;
  settled(): Promise<void>;
  bar(pubkey: string): "banned" | "timed-out" | null;
  withheld: number;
}

export interface TextBar {
  barred(pubkey: string, route: string): Promise<ServerBar>;
}

export class TextModeration implements TextBar {
  private readonly rules: VoiceModeration;
  private readonly targets = new Map<string, string>();
  private inflight: ReturnType<typeof setTimeout> | null = null;
  private again = false;
  private batch: ReturnType<typeof setTimeout> | null = null;
  private waiters: Array<() => void> = [];
  private subscribed = "";
  private readonly now: () => number;
  private readonly startedAt: number;
  withheld = 0;
  unanswered = 0;

  constructor(private readonly ports: TextModerationPorts) {
    this.now = ports.now ?? Date.now;
    this.startedAt = this.now();
    this.rules = new VoiceModeration(ports.serverId, ports.mayModerate, this.now);
    this.rules.linkedBar = (pubkey) => ports.linked?.bar(pubkey) ?? null;
  }

  private subscription(): string {
    return this.ports.subscription ?? SUBSCRIPTION;
  }

  presence(pubkey: string, action: string, at: number): void {
    this.rules.presence(pubkey, action, at);
  }

  voiceBarNow(pubkey: string, channel: string): BlockReason | null {
    this.watch(pubkey);
    return this.ports.linked?.bar(pubkey) ?? this.rules.removedFrom(pubkey, channel);
  }

  async voiceBar(pubkey: string, channel: string): Promise<BlockReason | null> {
    if (!PUBKEY.test(pubkey)) return null;
    this.watch(pubkey);
    if (this.ports.linked?.linked(pubkey)) await this.ports.linked.settled();
    if (!this.ready(pubkey)) await this.answer(pubkey);
    return this.voiceBarNow(pubkey, channel);
  }

  watch(pubkey: string): void {
    if (!PUBKEY.test(pubkey)) return;
    const answered = this.targets.get(pubkey);
    if (answered !== undefined) { this.targets.delete(pubkey); this.targets.set(pubkey, answered); return; }
    this.targets.set(pubkey, "");
    for (const oldest of this.targets.keys()) { if (this.targets.size <= MAX_TARGETS) break; this.targets.delete(oldest); }
    this.schedule();
  }

  private schedule(): void {
    if (this.batch) return;
    this.batch = setTimeout(() => { this.batch = null; this.refresh(); }, BATCH_MS);
  }

  private signers(): string[] {
    return [...new Set([this.ports.serverId.split(":")[0], ...this.ports.staff()])].sort();
  }

  refresh(): void {
    if (this.targets.size === 0) return;
    if (this.inflight) { this.again = true; return; }
    const signers = this.signers();
    const filters = moderationFilters(this.ports.serverId, signers, [...this.targets.keys()], this.ports.everyAction ? MODERATION_NAMESPACES : ["ban", "unban", "timeout"]);
    const key = JSON.stringify(filters);
    if (key === this.subscribed) return;
    this.subscribed = key;
    const asked = [...this.targets.keys()];
    const seen = new Set<string>();
    let grace: ReturnType<typeof setTimeout> | null = null;
    const settle = (answered: boolean): void => {
      if (this.inflight !== guard) return;
      clearTimeout(guard);
      if (grace) clearTimeout(grace);
      this.inflight = null;
      if (answered) for (const pubkey of asked) if (this.targets.has(pubkey)) this.targets.set(pubkey, signers.join());
      for (const wake of this.waiters.splice(0)) wake();
      if (this.again) { this.again = false; this.refresh(); }
    };
    const guard = setTimeout(() => { settle(false); }, this.waitMs());
    guard.unref?.();
    this.inflight = guard;
    this.ports.subscribe(this.subscription(), filters, (event) => { this.rules.ingest(event); }, (url) => {
      seen.add(String(url ?? seen.size));
      if (seen.size < this.ports.quorum) return;
      if (seen.size >= this.ports.connected()) settle(true);
      else grace ??= setTimeout(() => { settle(true); }, this.ports.graceMs ?? QUORUM_GRACE_MS);
    });
  }

  current(pubkey: string): ServerBar {
    this.watch(pubkey);
    return this.rules.outboundBar(pubkey);
  }

  private ready(pubkey: string): boolean {
    return this.targets.get(pubkey) === this.signers().join() && (this.ports.rolesKnown() || this.now() - this.startedAt >= (this.ports.rolesWaitMs ?? TEXT_ROLES_WAIT_MS));
  }

  private waitMs(): number {
    return this.ports.waitMs ?? (this.now() - this.startedAt < START_MS ? TEXT_ROLES_WAIT_MS : TEXT_MODERATION_WAIT_MS);
  }

  private async answer(pubkey: string): Promise<void> {
    const rolesLeft = this.ports.rolesKnown() ? 0 : Math.max(0, this.startedAt + (this.ports.rolesWaitMs ?? TEXT_ROLES_WAIT_MS) - this.now());
    const deadline = Date.now() + Math.max(this.waitMs(), rolesLeft);
    while (!this.ready(pubkey) && Date.now() < deadline) {
      await new Promise<void>((done) => {
        const timer = setTimeout(done, Math.min(100, Math.max(1, deadline - Date.now())));
        this.waiters.push(() => { clearTimeout(timer); done(); });
      });
      this.refresh();
    }
    if (!this.ready(pubkey)) this.unanswered += 1;
  }

  async barred(pubkey: string, route: string): Promise<ServerBar> {
    if (!PUBKEY.test(pubkey)) return null;
    this.watch(pubkey);
    if (this.ports.linked?.linked(pubkey)) await this.ports.linked.settled();
    if (!this.ready(pubkey)) await this.answer(pubkey);
    return this.verdict(pubkey, route);
  }

  clear(pubkey: string): boolean {
    return this.current(pubkey) === null && this.ready(pubkey);
  }

  private verdict(pubkey: string, route: string): ServerBar {
    const reason = this.current(pubkey);
    if (reason) {
      this.withheld += 1;
      if (this.ports.linked?.bar(pubkey)) this.ports.linked.withheld += 1;
      this.ports.blocked(pubkey, route, reason);
    }
    return reason;
  }

  samples(): MetricSample[] {
    return [
      { name: "bridge.moderation.text_withheld", value: this.withheld, kind: "counter" },
      { name: "bridge.moderation.text_unanswered", value: this.unanswered, kind: "counter" },
      { name: "bridge.moderation.text_authors_watched", value: this.targets.size, kind: "gauge" }
    ];
  }

  close(): void {
    if (this.batch) clearTimeout(this.batch);
    if (this.inflight) clearTimeout(this.inflight);
    this.batch = null;
    this.inflight = null;
    if (this.subscribed) this.ports.unsubscribe(this.subscription());
    this.subscribed = "";
    for (const wake of this.waiters.splice(0)) wake();
  }
}
