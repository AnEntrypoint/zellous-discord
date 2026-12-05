import { publishMeter } from "../publish-meter.js";
import { SimplePool, verifyEvent, type Event, type Filter } from "nostr-tools";
import { RelayPool } from "wireweave/relay-pool";
import WebSocket from "ws";
import type { NamePool } from "./names.js";

export interface SecondLookup {
  query(filters: Filter[], onEvent?: (event: Event) => void): Promise<Event[]>;
  close(): void;
}

export function createSecondLookup(relays: string[], maxWait: number = 3000): SecondLookup {
  const pool = new SimplePool({ enablePing: true });
  return {
    query: async (filters, onEvent = () => undefined) => (await Promise.all(filters.map((filter) => new Promise<Event[]>((done) => {
      const events: Event[] = [];
      pool.subscribeManyEose(relays, filter, { maxWait, onevent: (event) => { events.push(event); onEvent(event); }, onclose: () => done(events) });
    })))).flat(),
    close: () => pool.close(relays)
  };
}

interface RelayState {
  ws?: { readyState: number } | null;
  subIds?: Set<string>;
  queue?: string[];
  deferred?: Set<string>;
  maxReqs?: number;
}

export function relayRequestState(relays: Map<string, unknown> | undefined): Array<Record<string, unknown>> {
  return [...(relays ?? new Map<string, unknown>())].map(([url, value]) => {
    const relay = value as RelayState;
    return { url, ready: relay.ws?.readyState ?? null, open: relay.subIds?.size ?? 0, queued: relay.queue?.length ?? 0, waiting: (relay.queue ?? []).map((id) => id.slice(0, 24)), openIds: [...(relay.subIds ?? [])].map((id) => id.slice(0, 24)), deferred: relay.deferred?.size ?? 0, max: relay.maxReqs ?? null };
  });
}

export type DedicatedNamePool = NamePool & { connect(): void; disconnect(): void };

export function policyRelays(pool: DedicatedNamePool) {
  const paged = pool as unknown as { urls: string[]; subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose: (url?: string, asked?: number) => void, options?: { only?: string }): unknown };
  return {
    get urls(): readonly string[] { return paged.urls; },
    get relays() { return pool.relays; },
    subscribe: (id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string, asked?: number) => void, options?: { only?: string }) => paged.subscribe(id, filters, onEvent, onEose ?? (() => undefined), options),
    unsubscribe: (id: string) => pool.unsubscribe?.(id)
  };
}

export function createNameRelays(relays: string[]): DedicatedNamePool {
  const pool = new RelayPool({ relays, verifyEvent, WebSocketImpl: publishMeter.socket(WebSocket), autoRotate: false }) as DedicatedNamePool;
  pool.connect();
  return pool;
}
