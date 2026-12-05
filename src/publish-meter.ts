import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Event } from "nostr-tools";
import type { MetricSample } from "./observability.js";
import { trafficMeter } from "./traffic.js";

export const QUOTA_SHARE = 0.9;
export const SAVE_EVERY_MS = 30000;
const HOUR_MINUTES = 60;
const DAY_MS = 86400000;

export function publishCategory(event: { kind: number; tags?: string[][] }): string {
  const kind = event.kind;
  if (kind === 20043) return "guest_speaking";
  if (kind === 20042) return "typing";
  if (kind === 0) return "profile";
  if (kind === 5) return "delete";
  if (kind === 7) return "reaction";
  if (kind === 42) return "chat";
  if (kind === 11 || kind === 1111) return "forum";
  if (kind === 34550) return "server";
  if (kind === 30078) {
    const d = String(event.tags?.find((tag) => tag[0] === "d")?.[1] ?? "");
    if (d.startsWith("zellous-voice:")) return "voice_presence";
    if (d.startsWith("zellous-rtc:")) return "voice_signal";
    if (d.startsWith("zellous-voice-guests:")) return "guest_roster";
    if (d.startsWith("zellous-voice-bridge-limits:")) return "voice_limits";
    if (d.startsWith("zellous-presence:")) return "status";
    return "app_data";
  }
  return "other";
}

const LIVE_ONLY = new Set(["voice_presence", "voice_signal", "guest_roster", "guest_speaking", "typing", "voice_limits", "status"]);

export function durableCategory(category: string): boolean {
  return !LIVE_ONLY.has(category);
}

export function parseDailyCaps(value: string): Map<string, number> {
  const caps = new Map<string, number>();
  for (const part of value.split(",").map((item) => item.trim()).filter(Boolean)) {
    const found = /^(wss?:\/\/[^=\s]+?)\/?=(\d+)$/.exec(part);
    if (!found || Number(found[2]) < 1) throw new Error("RELAY_DAILY_CAPS entries are relay-url=events-per-day");
    caps.set(found[1], Number(found[2]));
  }
  return caps;
}

const cleanUrl = (url: string): string => String(url).replace(/\/+$/, "");

interface DayState {
  day: number;
  relays: Record<string, number>;
  kinds: Record<string, number>;
  withheld: Record<string, number>;
}

interface Minute {
  minute: number;
  relays: Record<string, number>;
  kinds: Record<string, number>;
}

export interface RelayRate {
  url: string;
  lastHour: number;
  today: number;
  capPerDay: number | null;
  allowedByNow: number | null;
  withheldToday: number;
}

export interface PublishRates {
  since: string;
  windowMinutes: number;
  relays: RelayRate[];
  kinds: Array<{ kind: string; lastHour: number; today: number }>;
}

export interface QuotaPool {
  publish(event: Event): unknown;
  relays?: Map<string, unknown>;
}

export interface SendingSocket {
  url: string;
  send(data: unknown, ...rest: never[]): unknown;
}

const bump = (into: Record<string, number>, key: string, by = 1): void => { into[key] = (into[key] ?? 0) + by; };

export class PublishMeter {
  private caps = new Map<string, number>();
  private readonly minutes: Minute[] = [];
  private readonly seen = new Set<string>();
  private state: DayState;
  private path: string | null = null;
  private savedAt = 0;
  private readonly wrapped = new WeakMap<object, unknown>();
  private readonly startedAt: number;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.startedAt = now();
    this.state = this.emptyDay();
  }

  private emptyDay(): DayState {
    return { day: Math.floor(this.now() / DAY_MS), relays: {}, kinds: {}, withheld: {} };
  }

  private today(): DayState {
    if (this.state.day !== Math.floor(this.now() / DAY_MS)) { this.state = this.emptyDay(); this.seen.clear(); }
    return this.state;
  }

  configure(path: string | null, caps: Map<string, number>): void {
    this.caps = new Map([...caps].map(([url, cap]) => [cleanUrl(url), cap]));
    if (!path || this.path === path) return;
    this.path = path;
    if (!existsSync(path)) return;
    try {
      const stored = JSON.parse(readFileSync(path, "utf8")) as DayState;
      if (stored.day === this.today().day) this.state = { ...this.emptyDay(), ...stored };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  save(force = false): void {
    if (!this.path || (!force && this.now() - this.savedAt < SAVE_EVERY_MS)) return;
    this.savedAt = this.now();
    writeFileSync(this.path + ".tmp", JSON.stringify(this.today()), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }

  frame(url: string, data: unknown): void {
    if (typeof data !== "string" || !data.startsWith("[\"EVENT\",")) return;
    let event: Event;
    try { event = (JSON.parse(data) as [string, Event])[1]; } catch { return; }
    this.record(cleanUrl(url), event);
  }

  record(url: string, event: Event): void {
    if (/^wss?:\/\/(127\.|localhost|\[::1\])/.test(url)) return;
    const day = this.today();
    const minute = Math.floor(this.now() / 60000);
    let slot = this.minutes[this.minutes.length - 1];
    if (!slot || slot.minute !== minute) {
      slot = { minute, relays: {}, kinds: {} };
      this.minutes.push(slot);
      while (this.minutes.length > 0 && this.minutes[0].minute <= minute - HOUR_MINUTES) this.minutes.shift();
    }
    bump(slot.relays, url);
    bump(day.relays, url);
    if (!this.seen.has(event.id)) {
      this.seen.add(event.id);
      if (this.seen.size > 20000) this.seen.delete(this.seen.values().next().value as string);
      const kind = publishCategory(event);
      bump(slot.kinds, kind);
      bump(day.kinds, kind);
    }
    this.save();
  }

  allowedByNow(url: string): number | null {
    const cap = this.caps.get(cleanUrl(url));
    if (cap === undefined) return null;
    const usable = Math.floor(cap * QUOTA_SHARE);
    const elapsed = (this.now() % DAY_MS) / DAY_MS;
    return Math.min(usable, Math.floor(usable * (elapsed + 1 / 24)));
  }

  admits(url: string, event: Event): boolean {
    const allowed = this.allowedByNow(url);
    if (allowed === null) return true;
    return durableCategory(publishCategory(event)) && (this.today().relays[cleanUrl(url)] ?? 0) < allowed;
  }

  attach(pool: QuotaPool): void {
    const publish = pool.publish.bind(pool);
    pool.publish = (event: Event) => {
      const relays = pool.relays;
      if (!relays || this.caps.size === 0) return publish(event);
      const aside = [...relays].filter(([url]) => !this.admits(url, event));
      for (const [url] of aside) { relays.delete(url); bump(this.today().withheld, cleanUrl(url)); }
      try {
        return publish(event);
      } finally {
        for (const [url, relay] of aside) relays.set(url, relay);
      }
    };
  }

  socket<T extends abstract new (...args: never[]) => unknown>(Base: T): T {
    const known = this.wrapped.get(Base);
    if (known) return known as T;
    const meter = this;
    const Socket = Base as unknown as new (...args: unknown[]) => SendingSocket;
    class Metered extends Socket {
      constructor(...args: unknown[]) {
        super(...args);
        const listening = this as unknown as { addEventListener?(type: string, listener: (event: { data: unknown }) => void): void };
        listening.addEventListener?.("message", (event) => { trafficMeter.incoming(this.url, event.data, this); });
      }

      override send(data: unknown, ...rest: never[]): unknown {
        trafficMeter.outgoing(this.url, data, this);
        meter.frame(this.url, data);
        return super.send(data, ...rest);
      }
    }
    this.wrapped.set(Base, Metered);
    this.wrapped.set(Metered, Metered);
    return Metered as unknown as T;
  }

  rates(): PublishRates {
    const day = this.today();
    const floor = Math.floor(this.now() / 60000) - HOUR_MINUTES;
    const hourRelays: Record<string, number> = {};
    const hourKinds: Record<string, number> = {};
    for (const slot of this.minutes) {
      if (slot.minute <= floor) continue;
      for (const [key, count] of Object.entries(slot.relays)) bump(hourRelays, key, count);
      for (const [key, count] of Object.entries(slot.kinds)) bump(hourKinds, key, count);
    }
    const urls = [...new Set([...Object.keys(day.relays), ...this.caps.keys()])].sort();
    const kinds = [...new Set([...Object.keys(day.kinds), ...Object.keys(hourKinds)])];
    return {
      since: new Date(this.startedAt).toISOString(),
      windowMinutes: Math.min(HOUR_MINUTES, Math.max(1, Math.ceil((this.now() - this.startedAt) / 60000))),
      relays: urls.map((url) => ({ url, lastHour: hourRelays[url] ?? 0, today: day.relays[url] ?? 0, capPerDay: this.caps.get(url) ?? null, allowedByNow: this.allowedByNow(url), withheldToday: day.withheld[url] ?? 0 })),
      kinds: kinds.map((kind) => ({ kind, lastHour: hourKinds[kind] ?? 0, today: day.kinds[kind] ?? 0 })).sort((a, b) => b.today - a.today)
    };
  }

  samples(): MetricSample[] {
    const rates = this.rates();
    const name = (value: string) => value.replace(/^wss?:\/\//, "").replace(/[^a-zA-Z0-9]+/g, "_");
    return [
      ...rates.relays.flatMap((relay): MetricSample[] => [
        { name: "publish_rate.relay." + name(relay.url) + ".last_hour", value: relay.lastHour, kind: "gauge" },
        { name: "publish_rate.relay." + name(relay.url) + ".today", value: relay.today, kind: "gauge" },
        { name: "publish_rate.relay." + name(relay.url) + ".withheld_today", value: relay.withheldToday, kind: "gauge" }
      ]),
      ...rates.kinds.map((kind): MetricSample => ({ name: "publish_rate.kind." + kind.kind + ".last_hour", value: kind.lastHour, kind: "gauge" }))
    ];
  }
}

export const publishMeter = new PublishMeter();
