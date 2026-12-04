import type { Event, Filter } from "nostr-tools";
import { dtag } from "../nostr.js";

export const NICK_WAIT_MS = 1500;
export const NICK_START_WAIT_MS = 8000;
const START_MS = 30000;
const SUBSCRIPTION = "zdb-moderator-nicks";
const NICK_MAX = 32;
const PUBKEY = /^[0-9a-f]{64}$/;

export interface ModeratorNickPorts {
  serverId: string;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose: (url?: string) => void): unknown;
  unsubscribe(id: string): unknown;
  connected(): number;
  quorum: number;
  mayModerate(author: string, target: string, action: string): boolean;
  staff(): string[];
  rolesKnown(): boolean;
  changed?(pubkey: string): void;
  now?: () => number;
  waitMs?: number;
  startWaitMs?: number;
}

export interface NickOverride {
  at: number;
  value: string;
}

export interface NickOverrides {
  ready(): Promise<void>;
  get(pubkey: string): NickOverride | null;
}

export class ModeratorNicks implements NickOverrides {
  private readonly set = new Map<string, Map<string, NickOverride>>();
  private readonly prefix: string;
  private readonly now: () => number;
  private readonly startedAt: number;
  private subscribed = "";
  private answered = "";
  private gaveUp = "";
  private readonly asked = new Set<string>();

  constructor(private readonly ports: ModeratorNickPorts) {
    this.now = ports.now ?? Date.now;
    this.startedAt = this.now();
    this.prefix = dtag("modnick", ports.serverId) + ":";
  }

  private signers(): string[] {
    for (const key of [this.ports.serverId.split(":")[0], ...this.ports.staff()]) if (PUBKEY.test(key)) this.asked.add(key);
    return [...this.asked].sort();
  }

  refresh(): void {
    const signers = this.signers();
    const key = signers.join();
    if (key === this.subscribed) return;
    this.subscribed = key;
    const seen = new Set<string>();
    this.ports.subscribe(SUBSCRIPTION, [{ kinds: [30078], authors: signers, "#s": [this.ports.serverId], limit: 500 }], (event) => { this.ingest(event); }, (url) => {
      seen.add(String(url ?? seen.size));
      if (seen.size >= Math.min(this.ports.quorum, Math.max(1, this.ports.connected()))) this.answered = key;
    });
  }

  ingest(event: Pick<Event, "kind" | "pubkey" | "created_at" | "tags" | "content">): void {
    if (event.kind !== 30078) return;
    const d = String(event.tags.find((tag) => tag[0] === "d")?.[1] ?? "");
    if (!d.startsWith(this.prefix)) return;
    const target = d.slice(this.prefix.length);
    if (!PUBKEY.test(target)) return;
    let body: { nick?: unknown };
    try { body = JSON.parse(event.content) as typeof body; } catch { return; }
    const byAuthor = this.set.get(target) ?? new Map<string, NickOverride>();
    if ((byAuthor.get(event.pubkey)?.at ?? -1) >= event.created_at) return;
    byAuthor.set(event.pubkey, { at: event.created_at, value: String(body?.nick ?? "").slice(0, NICK_MAX) });
    this.set.set(target, byAuthor);
    this.ports.changed?.(target);
  }

  get(pubkey: string): NickOverride | null {
    let found: NickOverride | null = null;
    for (const [author, item] of this.set.get(pubkey) ?? []) if ((!found || item.at > found.at) && this.ports.mayModerate(author, pubkey, "modnick")) found = item;
    return found;
  }

  private settled(): boolean {
    const key = this.signers().join();
    const rolesDone = this.ports.rolesKnown() || this.now() - this.startedAt >= (this.ports.startWaitMs ?? NICK_START_WAIT_MS);
    return rolesDone && (this.answered === key || this.gaveUp === key);
  }

  async ready(): Promise<void> {
    this.refresh();
    if (this.settled()) return;
    const starting = this.now() - this.startedAt < START_MS;
    const deadline = Date.now() + (starting ? this.ports.startWaitMs ?? NICK_START_WAIT_MS : this.ports.waitMs ?? NICK_WAIT_MS);
    while (!this.settled() && Date.now() < deadline) {
      await new Promise<void>((done) => setTimeout(done, 50));
      this.refresh();
    }
    if (!this.settled()) this.gaveUp = this.signers().join();
  }

  close(): void {
    if (this.subscribed) this.ports.unsubscribe(SUBSCRIPTION);
    this.subscribed = "";
  }
}
