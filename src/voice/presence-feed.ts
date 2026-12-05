import type { Event, Filter } from "nostr-tools";

export type PresenceListener = (event: Event) => void;

export class PresenceFeed {
  private covered = new Set<string>();
  private readonly latest = new Map<string, Map<string, Event>>();
  private readonly listeners = new Map<string, Set<PresenceListener>>();
  shared = 0;

  cover(dTags: string[]): void {
    this.covered = new Set(dTags);
    for (const dTag of [...this.latest.keys()]) if (!this.covered.has(dTag)) this.latest.delete(dTag);
  }

  covers(dTag: string): boolean {
    return this.covered.has(dTag);
  }

  publish(dTag: string, event: Event): void {
    if (!this.covered.has(dTag)) return;
    let authors = this.latest.get(dTag);
    if (!authors) { authors = new Map(); this.latest.set(dTag, authors); }
    const known = authors.get(event.pubkey);
    if (!known || event.created_at >= known.created_at) authors.set(event.pubkey, event);
    for (const listener of this.listeners.get(dTag) ?? []) listener(event);
  }

  attach(dTag: string, listener: PresenceListener): () => void {
    let set = this.listeners.get(dTag);
    if (!set) { set = new Set(); this.listeners.set(dTag, set); }
    set.add(listener);
    this.shared += 1;
    queueMicrotask(() => { if (set.has(listener)) for (const event of this.latest.get(dTag)?.values() ?? []) listener(event); });
    return () => { if (set.delete(listener)) this.shared -= 1; };
  }
}

export interface SharablePool {
  subscribe(id: string, filters: Filter[], onEvent: PresenceListener, onEose?: (url?: string) => void): unknown;
  unsubscribe(id: string): unknown;
}

function presenceTag(id: string, filters: Filter[]): string | null {
  if (!id.startsWith("voice-presence-") || filters.length !== 1) return null;
  const filter = filters[0];
  if (Object.keys(filter).sort().join() !== "#d,kinds" || filter.kinds?.join() !== "30078") return null;
  const tags = filter["#d"] ?? [];
  return tags.length === 1 ? tags[0] : null;
}

const sharing = new WeakSet<SharablePool>();

export function sharePresence(pool: SharablePool, feed: () => PresenceFeed | null): void {
  if (sharing.has(pool)) return;
  sharing.add(pool);
  const attached = new Map<string, () => void>();
  const subscribe = pool.subscribe.bind(pool);
  const unsubscribe = pool.unsubscribe.bind(pool);
  const release = (id: string): boolean => {
    const detach = attached.get(id);
    detach?.();
    return attached.delete(id);
  };
  pool.subscribe = (id, filters, onEvent, onEose) => {
    const had = release(id);
    const source = feed();
    const dTag = onEose ? null : presenceTag(id, filters);
    if (source && dTag && source.covers(dTag)) {
      if (!had) unsubscribe(id);
      attached.set(id, source.attach(dTag, onEvent));
      return id;
    }
    return subscribe(id, filters, onEvent, onEose);
  };
  pool.unsubscribe = (id) => release(id) ? undefined : unsubscribe(id);
}
