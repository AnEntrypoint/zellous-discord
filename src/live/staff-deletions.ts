import type { Event, Filter } from "nostr-tools";
import { policy, type PolicyStoreLike } from "wireweave";
import { PolicyHealth } from "./policy-health.js";

const MANAGE_MESSAGES = "manage-messages";
const HOLDER = "zdb-staff-deletions";
const MAX_PARKED = 200;

export interface StaffDeletionPorts {
  serverId: string;
  relays: number;
  pool: {
    subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void): unknown;
    unsubscribe(id: string): unknown;
  };
  now?: () => number;
  waitMs?: number;
}

interface Parked {
  pubkey: string;
  channelId: string;
  authorPubkey: string;
  act: () => void;
}

export class StaffDeletions {
  private readonly store: PolicyStoreLike;
  private readonly parked = new Map<string, Parked>();
  private readonly judge = () => { this.judgeParked(); };
  honoured = 0;
  refused = 0;
  readonly reads: PolicyHealth;

  constructor(private readonly ports: StaffDeletionPorts) {
    this.store = new policy.PolicyStore({ relayPool: ports.pool });
    this.reads = new PolicyHealth({ serverId: ports.serverId, relays: ports.relays, pool: ports.pool, read: (event) => { this.store.ingest(ports.serverId, event); }, good: this.judge, now: ports.now, waitMs: ports.waitMs });
  }

  policyStore(): PolicyStoreLike {
    return this.store;
  }

  start(): void {
    this.store.addEventListener("updated", this.judge);
    this.store.subscribe(this.ports.serverId, HOLDER);
    this.reads.start();
  }

  may(pubkey: string, channelId: string, authorPubkey: string): boolean {
    return this.reads.state() === "full" && this.store.decide(this.ports.serverId, pubkey, MANAGE_MESSAGES, { channel: "room-" + channelId, target: authorPubkey }).allow;
  }

  deletion(key: string, pubkey: string, channelId: string, authorPubkey: string, act: () => void): void {
    if (this.may(pubkey, channelId, authorPubkey)) {
      this.parked.delete(key);
      this.honoured += 1;
      act();
      return;
    }
    if (!this.parked.has(key)) this.refused += 1;
    this.parked.set(key, { pubkey, channelId, authorPubkey, act });
    if (this.parked.size > MAX_PARKED) this.parked.delete(this.parked.keys().next().value as string);
  }

  close(): void {
    this.reads.close();
    this.store.removeEventListener("updated", this.judge);
    this.store.unsubscribe(this.ports.serverId, HOLDER);
    this.parked.clear();
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "bridge.staff_deletions_honoured", value: this.honoured, kind: "counter" },
      { name: "bridge.staff_deletions_refused", value: this.refused, kind: "counter" },
      { name: "bridge.policy_events", value: this.store.events(this.ports.serverId).length, kind: "gauge" },
      ...this.reads.samples()
    ];
  }

  private judgeParked(): void {
    for (const [key, item] of [...this.parked]) if (this.may(item.pubkey, item.channelId, item.authorPubkey)) this.deletion(key, item.pubkey, item.channelId, item.authorPubkey, item.act);
  }
}
