import { verifyEvent, type Event, type Filter } from "nostr-tools";
import { dtag } from "../nostr.js";
import { liveClientAuthor } from "./source.js";

export interface NamePool {
  relays?: Map<string, { ws?: { readyState: number } | null }>;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void): unknown;
  unsubscribe?(id: string): unknown;
}

export interface NameOptions {
  waitMs?: number;
  refreshMs?: number;
  missRefreshMs?: number;
  maxWatched?: number;
  now?: () => number;
}

interface Entry {
  nick: { at: number; value: string; avatar: string } | null;
  profile: { at: number; name: string; displayName: string; username: string; picture: string } | null;
  subId: string;
  fetchedAt: number;
  settled: Promise<void>;
}

const KIND_METADATA = 0;
const KIND_APP_DATA = 30078;

export function cleanName(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ").replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim().slice(0, 64);
}

export function cleanPicture(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (text.length === 0 || text.length > 1900 || !/^https:\/\/[^\s"'<>()\\]+$/i.test(text)) return "";
  try { return new URL(text).protocol === "https:" ? text : ""; } catch { return ""; }
}

export function friendlyGuestName(pubkey: string): string {
  const short = liveClientAuthor(pubkey);
  return short ? "Zellous guest " + short.slice(-4) : "";
}

export function pickName(nick: string, profileName: string, displayName: string, username: string = ""): string {
  return nick || profileName || displayName || username;
}

export class ZellousNames {
  private readonly entries = new Map<string, Entry>();
  private readonly waitMs: number;
  private readonly refreshMs: number;
  private readonly missRefreshMs: number;
  private readonly maxWatched: number;
  private readonly now: () => number;
  private readonly nickD: string;

  constructor(private readonly pool: NamePool, serverId: string, options: NameOptions = {}) {
    this.waitMs = options.waitMs ?? 4000;
    this.refreshMs = options.refreshMs ?? 600000;
    this.missRefreshMs = options.missRefreshMs ?? 30000;
    this.maxWatched = options.maxWatched ?? 300;
    this.now = options.now ?? Date.now;
    this.nickD = dtag("nick", serverId);
  }

  peek(pubkey: string): string | null {
    const entry = this.entries.get(pubkey);
    if (!entry) return null;
    return pickName(entry.nick?.value ?? "", entry.profile?.name ?? "", entry.profile?.displayName ?? "", entry.profile?.username ?? "") || null;
  }

  peekAvatar(pubkey: string): string {
    const entry = this.entries.get(pubkey);
    return entry?.nick?.avatar || entry?.profile?.picture || "";
  }

  async resolveProfile(pubkey: string): Promise<{ name: string; avatar: string }> {
    const name = await this.resolve(pubkey);
    return { name, avatar: this.peekAvatar(pubkey) };
  }

  async resolve(pubkey: string): Promise<string> {
    const fallback = friendlyGuestName(pubkey);
    if (!fallback) return "";
    try {
      const entry = this.ensure(pubkey);
      await entry.settled;
    } catch {
      return this.peek(pubkey) ?? fallback;
    }
    return this.peek(pubkey) ?? fallback;
  }

  size(): number {
    return this.entries.size;
  }

  close(): void {
    for (const entry of this.entries.values()) this.pool.unsubscribe?.(entry.subId);    this.entries.clear();
  }

  private ensure(pubkey: string): Entry {
    const existing = this.entries.get(pubkey);
    if (existing) {
      const age = this.now() - existing.fetchedAt;
      const named = this.peek(pubkey) !== null;
      if (age < (named ? this.refreshMs : this.missRefreshMs)) return existing;
      this.pool.unsubscribe?.(existing.subId);
      this.entries.delete(pubkey);
      const next = this.open(pubkey, existing);
      return next;
    }
    this.evict();
    return this.open(pubkey, null);
  }

  private evict(): void {
    while (this.entries.size >= this.maxWatched) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      const entry = this.entries.get(oldest);
      if (entry) this.pool.unsubscribe?.(entry.subId);
      this.entries.delete(oldest);
    }
  }

  private open(pubkey: string, previous: Entry | null): Entry {
    const subId = "zdb-name-" + pubkey.slice(0, 16) + "-" + this.now().toString(36);
    let release: () => void = () => {};
    const settled = new Promise<void>((resolve) => { release = resolve; });
    const entry: Entry = { nick: previous?.nick ?? null, profile: previous?.profile ?? null, subId, fetchedAt: this.now(), settled };
    this.entries.set(pubkey, entry);
    const seen = new Set<string>();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      release();
      setTimeout(() => this.pool.unsubscribe?.(subId), 250).unref?.();
    };
    const timer = setTimeout(finish, this.waitMs);
    timer.unref?.();
    const openCount = () => Math.max(1, [...(this.pool.relays?.values() ?? [])].filter((relay) => relay.ws?.readyState === 1).length);
    this.pool.subscribe(subId, [{ kinds: [KIND_METADATA], authors: [pubkey] }, { kinds: [KIND_APP_DATA], authors: [pubkey], "#d": [this.nickD] }], (event) => this.accept(entry, pubkey, event), (url) => {
      seen.add(String(url ?? seen.size));
      if (seen.size >= openCount()) finish();
    });
    return entry;
  }

  private accept(entry: Entry, pubkey: string, event: Event): void {
    if (event.pubkey !== pubkey) return;
    try { if (!verifyEvent(event)) return; } catch { return; }
    let body: Record<string, unknown>;
    try { body = JSON.parse(event.content) as Record<string, unknown>; } catch { return; }
    if (!body || typeof body !== "object") return;
    if (event.kind === KIND_METADATA) {
      if (entry.profile && entry.profile.at >= event.created_at) return;
      entry.profile = { at: event.created_at, name: cleanName(body.name), displayName: cleanName(body.display_name), username: cleanName(body.username), picture: cleanPicture(body.picture) };
    } else if (event.kind === KIND_APP_DATA) {
      const d = (event.tags ?? []).find((tag) => tag[0] === "d")?.[1];
      if (d !== this.nickD) return;
      if (entry.nick && entry.nick.at >= event.created_at) return;
      entry.nick = { at: event.created_at, value: cleanName(body.nick), avatar: cleanPicture(body.avatar) };
    }
  }
}
