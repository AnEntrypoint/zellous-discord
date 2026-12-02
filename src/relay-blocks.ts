import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Event } from "nostr-tools";
import type { MetricSample } from "./observability.js";

export const BLOCK_BASE_MS = 600000;
export const RATE_BASE_MS = 60000;
export const BACKOFF_MAX_MS = 6 * 3600000;
export const PROBE_WAIT_MS = 15000;

export type RefusalKind = "blocked" | "rate-limited";

export interface RelayBlock {
  url: string;
  kind: RefusalKind;
  reason: string;
  level: number;
  until: number;
  since: number;
}

export function refusalKind(reason: string): RefusalKind | null {
  const text = reason.toLowerCase();
  if (/temporarily (blocked|banned)|\b(ip|you|your address)\b[^.]{0,40}\b(blocked|banned|blacklisted)\b/.test(text)) return "blocked";
  if (/^rate-limited:|too many (events|messages|publishes)|slow down|noting too much/.test(text)) return "rate-limited";
  return null;
}

export function statedWaitMs(reason: string): number | null {
  const found = /(?:retry|wait|try again|for|in)\D{0,12}(\d{1,6})\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|h)\b/i.exec(reason);
  if (!found) return null;
  const unit = found[2].toLowerCase()[0];
  return Math.min(BACKOFF_MAX_MS, Number(found[1]) * (unit === "h" ? 3600000 : unit === "m" ? 60000 : 1000));
}

export interface BlockablePool {
  publish(event: Event): unknown;
  addEventListener(name: string, listener: (event: { detail?: unknown }) => void): void;
  relays?: Map<string, unknown>;
  _drainPending?: (url: string, ws: unknown) => unknown;
}

export class RelayBlocks {
  private readonly blocks = new Map<string, RelayBlock>();
  private readonly probes = new Map<string, number>();
  private path: string | null = null;
  private opened = 0;
  private held = 0;
  onChange: (change: "opened" | "extended" | "cleared", block: RelayBlock) => void = () => undefined;

  constructor(private readonly now: () => number = () => Date.now()) {}

  persistTo(path: string, configured: string[]): void {
    if (this.path === path) return;
    this.path = path;
    if (!existsSync(path)) return;
    let stored: RelayBlock[] = [];
    try {
      stored = JSON.parse(readFileSync(path, "utf8")) as RelayBlock[];
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    for (const block of stored) if (configured.includes(block?.url) && Number.isFinite(block.until)) this.blocks.set(block.url, block);
    if (this.blocks.size !== stored.length) this.save();
  }

  private save(): void {
    if (!this.path) return;
    writeFileSync(this.path + ".tmp", JSON.stringify([...this.blocks.values()]), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }

  rejected(url: string, reason: string): void {
    const kind = refusalKind(reason);
    if (!url || !kind) return;
    const now = this.now();
    const previous = this.blocks.get(url);
    if (previous && now < previous.until) return;
    const level = (previous?.level ?? 0) + 1;
    const wait = statedWaitMs(reason) ?? Math.min(BACKOFF_MAX_MS, (kind === "blocked" ? BLOCK_BASE_MS : RATE_BASE_MS) * 2 ** (level - 1));
    const block: RelayBlock = { url, kind, reason: reason.slice(0, 120), level, until: now + wait, since: previous?.since ?? now };
    this.blocks.set(url, block);
    this.probes.delete(url);
    if (!previous) this.opened += 1;
    this.save();
    this.onChange(previous ? "extended" : "opened", block);
  }

  accepted(url: string): void {
    const block = this.blocks.get(url);
    if (!block || this.now() < block.until) return;
    this.blocks.delete(url);
    this.probes.delete(url);
    this.save();
    this.onChange("cleared", block);
  }

  withhold(url: string, open: boolean = true): boolean {
    const block = this.blocks.get(url);
    if (!block) return false;
    const now = this.now();
    if (now < block.until) return true;
    const probe = this.probes.get(url);
    if (probe !== undefined && now - probe < PROBE_WAIT_MS) return true;
    if (open) this.probes.set(url, now);
    return false;
  }

  urls(): string[] {
    return [...this.blocks.keys()];
  }

  list(): RelayBlock[] {
    return [...this.blocks.values()].map((block) => ({ ...block }));
  }

  samples(): MetricSample[] {
    return [
      { name: "relays.blocked", value: this.blocks.size, kind: "gauge" },
      { name: "relays.block_episodes", value: this.opened, kind: "counter" },
      { name: "relays.publishes_withheld", value: this.held, kind: "counter" }
    ];
  }

  attach(pool: BlockablePool): void {
    pool.addEventListener("reject", (event) => { const detail = event.detail as { url?: string; reason?: string } | undefined; this.rejected(String(detail?.url ?? ""), String(detail?.reason ?? "")); });
    pool.addEventListener("ok", (event) => this.accepted(String((event.detail as { url?: string } | undefined)?.url ?? "")));
    const publish = pool.publish.bind(pool);
    pool.publish = (event: Event) => {
      const relays = pool.relays;
      if (!relays || this.blocks.size === 0) return publish(event);
      const aside: Array<[string, unknown]> = [];
      for (const [url, relay] of relays) if (this.withhold(url, (relay as { ws?: { readyState?: number } } | null)?.ws?.readyState === 1)) aside.push([url, relay]);
      for (const [url] of aside) relays.delete(url);
      this.held += aside.length;
      try {
        return publish(event);
      } finally {
        for (const [url, relay] of aside) relays.set(url, relay);
      }
    };
    const drain = pool._drainPending?.bind(pool);
    if (drain) pool._drainPending = (url: string, ws: unknown) => { const block = this.blocks.get(url); return block && this.now() < block.until ? undefined : drain(url, ws); };
  }
}

export const relayBlocks = new RelayBlocks();
