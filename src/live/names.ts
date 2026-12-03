import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { verifyEvent, type Event, type Filter } from "nostr-tools";
import { dtag } from "../nostr.js";
import { liveClientAuthor } from "./source.js";
import type { NickOverrides } from "./moderator-nicks.js";

export interface NamePool {
  relays?: Map<string, { ws?: { readyState: number } | null }>;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void): unknown;
  unsubscribe?(id: string): unknown;
}

export type NameMiss = "recovered" | "fallback";

export interface NameOptions {
  retryDelayMs?: number;
  direct?: (filters: Filter[], onEvent?: (event: Event) => void) => Promise<Event[]>;
  memoryPath?: string;
  overrides?: NickOverrides;
  report?: (outcome: NameMiss, pubkey: string) => void;
  waitMs?: number;
  refreshMs?: number;
  missRefreshMs?: number;
  quorumGraceMs?: number;
  repeatWaitMs?: number;
  firstWaitMs?: number;
  nameGraceMs?: number;
  maxPrefetch?: number;
  maxWatched?: number;
  now?: () => number;
}

interface Known {
  nick: { at: number; value: string; avatar: string } | null;
  profile: { at: number; name: string; displayName: string; username: string; picture: string } | null;
}

interface Entry extends Known {
  subId: string;
  fetchedAt: number;
  settled: Promise<void>;
}

const KIND_METADATA = 0;
const KIND_APP_DATA = 30078;
const MEMORY_CAP = 3000;
const PREFETCH_QUEUE_CAP = 300;
const VERSIONS_ASKED = 3;

const nameOf = (known: Known): string => pickName(known.nick?.value ?? "", known.profile?.name ?? "", known.profile?.displayName ?? "", known.profile?.username ?? "");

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

const SIGHTED_KINDS = new Set([5, 7, 11, 42, 1111, 20042]);

export function sightedAuthor(event: Event): string | null {
  const tags = event.tags ?? [];
  if (tags.some((tag) => tag[0] === "t" && tag[1] === "zdb-bridge")) return null;
  const voice = event.kind === KIND_APP_DATA && String(tags.find((tag) => tag[0] === "d")?.[1] ?? "").startsWith("zellous-voice:");
  return voice || SIGHTED_KINDS.has(event.kind) ? event.pubkey : null;
}

export function watchAuthors<T extends NamePool>(pool: T, seen: (pubkey: string) => void): T {
  return new Proxy(pool, {
    get(target, property) {
      if (property === "subscribe") return (id: string, filters: Filter[], onEvent: (event: Event, url?: string) => void, onEose?: (url?: string) => void) => target.subscribe(id, filters, ((event: Event, url?: string) => { const author = sightedAuthor(event); if (author) seen(author); onEvent(event, url); }) as (event: Event) => void, onEose);
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

export class ZellousNames {
  private readonly entries = new Map<string, Entry>();
  private readonly waitMs: number;
  private readonly refreshMs: number;
  private readonly missRefreshMs: number;
  private readonly maxWatched: number;
  private readonly now: () => number;
  private readonly nickD: string;
  private readonly retryDelayMs: number;
  private readonly quorumGraceMs: number;
  private readonly repeatWaitMs: number;
  private readonly firstWaitMs: number;
  private readonly nameGraceMs: number;
  private readonly maxPrefetch: number;
  private readonly waiting = new Set<string>();
  private prefetching = 0;
  private closed = false;
  private readonly missed = new Set<string>();
  private readonly memory = new Map<string, Known>();

  constructor(private readonly pool: NamePool, serverId: string, private readonly options: NameOptions = {}) {
    this.waitMs = options.waitMs ?? 4000;
    this.refreshMs = options.refreshMs ?? 600000;
    this.missRefreshMs = options.missRefreshMs ?? 10000;
    this.retryDelayMs = options.retryDelayMs ?? 150;
    this.quorumGraceMs = options.quorumGraceMs ?? 600;
    this.repeatWaitMs = options.repeatWaitMs ?? 250;
    this.firstWaitMs = options.firstWaitMs ?? 2200;
    this.nameGraceMs = options.nameGraceMs ?? 250;
    this.maxPrefetch = options.maxPrefetch ?? 4;
    this.maxWatched = options.maxWatched ?? 300;
    this.now = options.now ?? Date.now;
    this.nickD = dtag("nick", serverId);
    this.load();
  }

  private load(): void {
    const path = this.options.memoryPath;
    if (!path || !existsSync(path)) return;
    try {
      for (const [pubkey, known] of Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, Known>)) if (nameOf(known)) this.memory.set(pubkey, known);
    } catch {
      this.memory.clear();
    }
  }

  private remember(pubkey: string, entry: Entry): void {
    if (!nameOf(entry)) return;
    const known: Known = { nick: entry.nick, profile: entry.profile };
    if (JSON.stringify(this.memory.get(pubkey)) === JSON.stringify(known)) return;
    this.memory.delete(pubkey);
    this.memory.set(pubkey, known);
    while (this.memory.size > MEMORY_CAP) this.memory.delete(this.memory.keys().next().value as string);
    const path = this.options.memoryPath;
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path + ".tmp", JSON.stringify(Object.fromEntries(this.memory)), { mode: 0o600 });
      renameSync(path + ".tmp", path);
    } catch {
      return;
    }
  }

  peek(pubkey: string): string | null {
    const known = this.entries.get(pubkey) ?? this.memory.get(pubkey);
    const set = this.options.overrides?.get(pubkey);
    if (set && set.at >= (known?.nick?.at ?? 0)) return cleanName(set.value) || (known ? nameOf({ nick: null, profile: known.profile }) : "") || null;
    return (known && nameOf(known)) || null;
  }

  peekAvatar(pubkey: string): string {
    const entry = this.entries.get(pubkey) ?? this.memory.get(pubkey);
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
      await this.options.overrides?.ready();      const limit = nameOf(entry) || this.missed.has(pubkey) ? this.repeatWaitMs : this.firstWaitMs;
      let timer: NodeJS.Timeout | null = null;
      await Promise.race([entry.settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, limit); })]).finally(() => { if (timer) clearTimeout(timer); });
    } catch {
      return this.peek(pubkey) ?? fallback;
    }
    return this.peek(pubkey) ?? fallback;
  }

  prefetch(pubkey: string): void {
    if (this.closed || this.entries.has(pubkey) || !friendlyGuestName(pubkey)) return;
    if (this.waiting.size >= PREFETCH_QUEUE_CAP) return;
    this.waiting.add(pubkey);
    this.drain();
  }

  private drain(): void {
    while (!this.closed && this.prefetching < this.maxPrefetch) {
      const pubkey = this.waiting.values().next().value as string | undefined;
      if (pubkey === undefined) return;
      this.waiting.delete(pubkey);
      if (this.entries.has(pubkey)) continue;
      this.prefetching += 1;
      void this.ensure(pubkey).settled.finally(() => { this.prefetching -= 1; this.drain(); });
    }
  }

  size(): number {
    return this.entries.size;
  }

  close(): void {
    this.closed = true;
    this.waiting.clear();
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
    const known = previous ?? this.memory.get(pubkey) ?? null;
    const entry: Entry = { nick: known?.nick ?? null, profile: known?.profile ?? null, subId, fetchedAt: this.now(), settled };
    this.entries.set(pubkey, entry);
    const seen = new Set<string>();
    let done = false;
    let grace: NodeJS.Timeout | null = null;
    let found: NodeJS.Timeout | null = null;
    let second: Promise<void> | null = null;
    let secondTimer: NodeJS.Timeout | null = null;
    const released = () => {
      if (found) clearTimeout(found);
      release();
      setTimeout(() => this.pool.unsubscribe?.(subId), 250).unref?.();
    };
    const named = () => { if (!found) found = setTimeout(released, this.nameGraceMs); };
    const filters: Filter[] = [{ kinds: [KIND_METADATA], authors: [pubkey], limit: VERSIONS_ASKED }, { kinds: [KIND_APP_DATA], authors: [pubkey], "#d": [this.nickD], limit: VERSIONS_ASKED }];
    let primary = false;
    const take = (event: Event) => { this.accept(entry, pubkey, event); if (nameOf(entry)) named(); };
    const ask = (): Promise<void> => {
      if (secondTimer) clearTimeout(secondTimer);
      second ??= nameOf(entry) || !this.options.direct ? Promise.resolve() : this.options.direct(filters, take).then((events) => { for (const event of events) take(event); }, () => { entry.fetchedAt = 0; });
      return second;
    };
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      const early = nameOf(entry) !== "" && second === null;
      void (early ? Promise.resolve() : ask()).then(() => this.complete(entry, pubkey, second !== null && !primary)).finally(released);
    };
    const timer = setTimeout(finish, this.waitMs);
    timer.unref?.();
    if (!nameOf(entry)) { secondTimer = setTimeout(() => { if (!nameOf(entry)) void ask(); }, this.retryDelayMs); secondTimer.unref?.(); }
    const openCount = () => Math.max(1, [...(this.pool.relays?.values() ?? [])].filter((relay) => relay.ws?.readyState === 1).length);
    this.pool.subscribe(subId, filters, (event) => { const before = nameOf(entry); take(event); if (!before && nameOf(entry)) primary = true; }, (url) => {
      seen.add(String(url ?? seen.size));
      if (seen.size >= openCount()) finish();
      else if (!grace && !nameOf(entry) && seen.size > openCount() / 2) { grace = setTimeout(() => { if (!nameOf(entry)) finish(); }, this.quorumGraceMs); grace.unref?.(); }
    });
    return entry;
  }

  private complete(entry: Entry, pubkey: string, asked: boolean): void {
    if (nameOf(entry)) {
      this.missed.delete(pubkey);
      this.remember(pubkey, entry);
      if (asked) this.options.report?.("recovered", pubkey);
      return;
    }
    this.missed.add(pubkey);
    while (this.missed.size > MEMORY_CAP) this.missed.delete(this.missed.values().next().value as string);
    this.options.report?.("fallback", pubkey);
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
