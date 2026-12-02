import { SimplePool, type Event, type Filter } from "nostr-tools";

export async function freshRelayQuery(relays: string[], filters: Filter[], maxWait: number = 6000): Promise<Event[]> {
  const pool = new SimplePool();
  try {
    return (await Promise.all(filters.map((filter) => pool.querySync(relays, filter, { maxWait })))).flat();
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
    return { url, ready: relay.ws?.readyState ?? null, open: relay.subIds?.size ?? 0, queued: relay.queue?.length ?? 0, deferred: relay.deferred?.size ?? 0, max: relay.maxReqs ?? null };
  });
}
