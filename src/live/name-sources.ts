import { SimplePool, verifyEvent, type Event, type Filter } from "nostr-tools";
import { RelayPool } from "wireweave/relay-pool";
import WebSocket from "ws";
import type { NamePool } from "./names.js";

export async function freshRelayQuery(relays: string[], filters: Filter[], onEvent: (event: Event) => void = () => undefined, maxWait: number = 3000): Promise<Event[]> {
  const pool = new SimplePool();
  try {
    return (await Promise.all(filters.map((filter) => new Promise<Event[]>((done) => {
      const events: Event[] = [];
      pool.subscribeManyEose(relays, filter, { maxWait, onevent: (event) => { events.push(event); onEvent(event); }, onclose: () => done(events) });
    })))).flat();
  } finally {
    pool.close(relays);
  }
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

export function createNameRelays(relays: string[]): DedicatedNamePool {
  const pool = new RelayPool({ relays, verifyEvent, WebSocketImpl: WebSocket, autoRotate: false }) as DedicatedNamePool;
  pool.connect();
  return pool;
}
