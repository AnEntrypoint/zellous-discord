import type { Event, Filter } from "nostr-tools";
import { policy, type PolicyStoreLike } from "wireweave";

const MANAGE_MESSAGES = "manage-messages";
const HOLDER = "zdb-staff-deletions";
const MAX_PARKED = 200;

export interface StaffDeletionPorts {
  serverId: string;
  pool: {
    subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): unknown;
    unsubscribe(id: string): unknown;
  };
}

interface Parked {
  pubkey: string;
  channelId: string;
  act: () => void;
}

export class StaffDeletions {
  private readonly store: PolicyStoreLike;
  private readonly parked = new Map<string, Parked>();
  private readonly judge = () => { this.judgeParked(); };
  honoured = 0;
  refused = 0;

  constructor(private readonly ports: StaffDeletionPorts) {
    this.store = new policy.PolicyStore({ relayPool: ports.pool });
  }

  policyStore(): PolicyStoreLike {
    return this.store;
  }

  start(): void {
    this.store.addEventListener("updated", this.judge);
    this.store.subscribe(this.ports.serverId, HOLDER);
  }

  may(pubkey: string, channelId: string): boolean {
    return this.store.decide(this.ports.serverId, pubkey, MANAGE_MESSAGES, { channel: "room-" + channelId }).allow;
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
    this.store.removeEventListener("updated", this.judge);
    this.store.unsubscribe(this.ports.serverId, HOLDER);
    this.parked.clear();
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "bridge.staff_deletions_honoured", value: this.honoured, kind: "counter" },
      { name: "bridge.staff_deletions_refused", value: this.refused, kind: "counter" },
      { name: "bridge.policy_events", value: this.store.events(this.ports.serverId).length, kind: "gauge" }
    ];
  }

  private judgeParked(): void {
    for (const [key, item] of [...this.parked]) if (this.may(item.pubkey, item.channelId)) this.deletion(key, item.pubkey, item.channelId, item.act);
  }
}
