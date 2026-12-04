import type { Event, Filter } from "nostr-tools";
import { reports } from "wireweave";

export const REPORT_WAIT_MS = 4000;
const SUBSCRIPTION = "zdb-report-queue";

export interface ReportItem {
  target: string;
  eventId: string;
  pubkey: string;
  at: number;
  flagged: boolean;
  reports: Array<{ by: string; reason: string; at: number; flag: boolean }>;
}

export interface ReportReaderPorts {
  serverId: string;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose: (url?: string) => void): unknown;
  unsubscribe(id: string): unknown;
  quorum: number;
  mayResolve(pubkey: string, target: string): boolean;
  isFlagger(pubkey: string): boolean;
  rulesKnown(): boolean;
  now?: () => number;
  waitMs?: number;
}

export type ReportRead = { ok: true; items: ReportItem[] } | { ok: false };

export class ReportReader {
  private inflight: Promise<ReportRead> | null = null;

  constructor(private readonly ports: ReportReaderPorts) {}

  read(): Promise<ReportRead> {
    this.inflight ??= this.collect().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private collect(): Promise<ReportRead> {
    const events = new Map<string, Event>();
    const answered = new Set<string>();
    return new Promise((resolve) => {
      let done = false;
      const finish = (complete: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        this.ports.unsubscribe(SUBSCRIPTION);
        if (!complete || !this.ports.rulesKnown()) { resolve({ ok: false }); return; }
        const now = (this.ports.now ?? Date.now)();
        resolve({ ok: true, items: reports.queueOf({ events: [...events.values()], serverId: this.ports.serverId, mayResolve: (pubkey: string, target: string) => this.ports.mayResolve(pubkey, target), isFlagger: (pubkey: string) => this.ports.isFlagger(pubkey), now }) as ReportItem[] });
      };
      const guard = setTimeout(() => { finish(answered.size >= this.ports.quorum); }, this.ports.waitMs ?? REPORT_WAIT_MS);
      this.ports.subscribe(SUBSCRIPTION, reports.reportFilters(this.ports.serverId) as Filter[], (event) => { events.set(event.id, event); }, (url) => {
        answered.add(String(url ?? answered.size));
        if (answered.size >= this.ports.quorum) setTimeout(() => { finish(true); }, 300);
      });
    });
  }
}
