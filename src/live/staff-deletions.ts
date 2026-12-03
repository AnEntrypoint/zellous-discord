import { verifyEvent, type Event, type Filter } from "nostr-tools";
import { policy } from "wireweave";

export const POLICY_SUBSCRIPTION = "zdb-policy";
const MANAGE_MESSAGES = "manage-messages";
const MAX_EVENTS = 2000;
const MAX_PARKED = 200;
const BATCH_MS = 250;

export interface StaffDeletionPorts {
  serverId: string;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): unknown;
  unsubscribe(id: string): unknown;
  now?: () => number;
  batchMs?: number;
}

interface Parked {
  pubkey: string;
  channelId: string;
  act: () => void;
}

export class StaffDeletions {
  private readonly events = new Map<string, Event>();
  private readonly parked = new Map<string, Parked>();
  private subscribed = "";
  private pending: ReturnType<typeof setTimeout> | null = null;
  honoured = 0;
  refused = 0;

  constructor(private readonly ports: StaffDeletionPorts) {}

  start(): void {
    this.watch();
  }

  observe(event: Event): void {
    if (event.kind !== policy.POLICY_KIND || !verifyEvent({ ...event })) return;
    const key = event.pubkey + ":" + String(event.tags.find((tag) => tag[0] === "d")?.[1] ?? event.id);
    const held = this.events.get(key);
    if (held && held.created_at >= event.created_at) return;
    if (!held && this.events.size >= MAX_EVENTS) return;
    this.events.set(key, event);
    this.pending ??= setTimeout(() => { this.pending = null; this.watch(); this.judgeParked(); }, this.ports.batchMs ?? BATCH_MS);
  }

  may(pubkey: string, channelId: string): boolean {
    return policy.decide({ events: [...this.events.values()], server: this.ports.serverId, now: this.now(), verify: () => true, channel: "room-" + channelId, subject: pubkey, permission: MANAGE_MESSAGES }).allow;
  }

  deletion(key: string, pubkey: string, channelId: string, act: () => void): void {
    if (this.may(pubkey, channelId)) {
      this.parked.delete(key);
      this.honoured += 1;
      act();
      return;
    }
    if (!this.parked.has(key)) this.refused += 1;
    this.parked.set(key, { pubkey, channelId, act });
    if (this.parked.size > MAX_PARKED) this.parked.delete(this.parked.keys().next().value as string);
  }

  close(): void {
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    this.parked.clear();
    this.ports.unsubscribe(POLICY_SUBSCRIPTION);
    this.subscribed = "";
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "bridge.staff_deletions_honoured", value: this.honoured, kind: "counter" },
      { name: "bridge.staff_deletions_refused", value: this.refused, kind: "counter" },
      { name: "bridge.policy_events", value: this.events.size, kind: "gauge" }
    ];
  }

  private judgeParked(): void {
    for (const [key, item] of [...this.parked]) if (this.may(item.pubkey, item.channelId)) this.deletion(key, item.pubkey, item.channelId, item.act);
  }

  private now(): number {
    return (this.ports.now ?? Date.now)();
  }

  private watch(): void {
    const server = this.ports.serverId;
    const state = policy.resolve({ events: [...this.events.values()], server, now: this.now(), verify: () => true });
    const filters = policy.filters({ server, state }) as Filter[];
    const key = JSON.stringify(filters);
    if (key === this.subscribed) return;
    if (this.subscribed) this.ports.unsubscribe(POLICY_SUBSCRIPTION);
    this.subscribed = key;
    this.ports.subscribe(POLICY_SUBSCRIPTION, filters, (event) => { this.observe(event); });
  }
}
