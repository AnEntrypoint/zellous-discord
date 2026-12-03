import type { Event } from "nostr-tools/pure";
import type { Guest, GuestPublisher } from "./engine.js";
import { EDGE_MAX_PER_SEC, edgeEvent, GUESTS_EMPTY_HEARTBEAT_MS, GUESTS_HEARTBEAT_MS, rosterEvent } from "./events.js";

export interface EventPool {
  publish(event: Event): unknown;
}

export interface PublisherLog {
  warn(message: string, detail?: Record<string, unknown>): void;
}

export class RelayGuestPublisher implements GuestPublisher {
  private readonly rooms = new Map<string, { guests: Guest[]; lastCreated: number; sentAt: number; heartbeat: NodeJS.Timeout | null }>();
  rosterEvents = 0;
  edgeEvents = 0;
  edgesDropped = 0;
  private readonly edgeTimes = new Map<string, number[]>();
  failures = 0;
  lastRosterAt = 0;
  lastRosterRoom = "";
  readonly startedAt: number;

  constructor(private readonly pool: EventPool, private secretKey: Uint8Array | null, private readonly serverId: string, private readonly log: PublisherLog, private readonly now: () => number = Date.now, private readonly heartbeatMs: number = GUESTS_HEARTBEAT_MS, private readonly emptyHeartbeatMs: number = GUESTS_EMPTY_HEARTBEAT_MS) {
    this.startedAt = now();
  }

  resign(secretKey: Uint8Array | null): void {
    this.secretKey = secretKey;
    for (const [roomId, state] of this.rooms) this.send(roomId, state);
  }

  roster(roomId: string, guests: Guest[]): void {
    const state = this.rooms.get(roomId) ?? { guests: [], lastCreated: 0, sentAt: 0, heartbeat: null };
    state.guests = guests;
    this.rooms.set(roomId, state);
    this.send(roomId, state);
    if (state.heartbeat) clearInterval(state.heartbeat);
    state.heartbeat = setInterval(() => this.send(roomId, state), this.intervalFor(state.guests));
    state.heartbeat.unref();
  }

  private intervalFor(guests: Guest[]): number {
    return guests.length > 0 ? this.heartbeatMs : Math.max(this.heartbeatMs, this.emptyHeartbeatMs);
  }

  rosterOverdueMs(): number {
    if (this.rooms.size === 0) return Math.max(0, this.rosterAgeMs() - this.heartbeatMs);
    return Math.max(0, ...[...this.rooms.values()].map((state) => this.now() - state.sentAt - this.intervalFor(state.guests)));
  }

  rosterAgeMs(): number {
    return this.now() - (this.lastRosterAt || this.startedAt);
  }

  roomCount(): number {
    return this.rooms.size;
  }

  private send(roomId: string, state: { guests: Guest[]; lastCreated: number; sentAt: number }): void {
    state.sentAt = this.now();
    if (!this.secretKey) return;
    const created = Math.max(Math.floor(this.now() / 1000), state.lastCreated + 1);
    state.lastCreated = created;
    this.publish(rosterEvent(this.secretKey, this.serverId, roomId, state.guests, created, this.now()), "roster");
    this.rosterEvents += 1;
    this.lastRosterAt = this.now();
    this.lastRosterRoom = roomId;
  }

  edge(roomId: string, userId: string, speaking: boolean): void {
    if (!this.secretKey) return;
    const now = this.now();
    const recent = (this.edgeTimes.get(userId) ?? []).filter((at) => now - at < 1000);
    if (recent.length >= EDGE_MAX_PER_SEC) { this.edgesDropped += 1; this.edgeTimes.set(userId, recent); return; }
    recent.push(now);
    this.edgeTimes.set(userId, recent);
    this.publish(edgeEvent(this.secretKey, roomId, userId, speaking, this.now()), "edge");
    this.edgeEvents += 1;
  }

  private publish(event: Event, label: string): void {
    try {
      const result = this.pool.publish(event) as Promise<unknown> | undefined;
      if (result && typeof (result as Promise<unknown>).catch === "function") (result as Promise<unknown>).catch((error: unknown) => this.fail(label, error));
    } catch (error) { this.fail(label, error); }
  }

  private fail(label: string, error: unknown): void {
    this.failures += 1;
    this.log.warn("guest event publish failed", { label, message: error instanceof Error ? error.message : String(error) });
  }

  stop(): void {
    for (const state of this.rooms.values()) if (state.heartbeat) clearInterval(state.heartbeat);
    this.rooms.clear();
    this.edgeTimes.clear();
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "guests.roster_events", value: this.rosterEvents, kind: "counter" },
      { name: "guests.edge_events", value: this.edgeEvents, kind: "counter" },
      { name: "guests.publish_failures", value: this.failures, kind: "counter" },
      { name: "guests.edges_dropped", value: this.edgesDropped, kind: "counter" },
      { name: "guests.rooms", value: this.rooms.size, kind: "gauge" },
      { name: "guests.roster_age_seconds", value: Math.round(this.rosterAgeMs() / 1000), kind: "gauge" }, { name: "guests.roster_overdue_seconds", value: Math.round(this.rosterOverdueMs() / 1000), kind: "gauge" }
    ];
  }
}
