import type { MetricSample } from "./observability.js";

const SEEN_PER_RELAY = 20000;
const SEEN_ANYWHERE = 40000;
const TOP = 20;

export interface RelayTraffic {
  inBytes: number;
  outBytes: number;
  events: number;
  eventBytes: number;
  repeats: number;
  repeatBytes: number;
  otherRelayFirst: number;
  eose: number;
  reqs: number;
  filters: number;
  closes: number;
}

export interface SubTraffic {
  events: number;
  bytes: number;
  repeats: number;
  reqs: number;
}

const emptyRelay = (): RelayTraffic => ({ inBytes: 0, outBytes: 0, events: 0, eventBytes: 0, repeats: 0, repeatBytes: 0, otherRelayFirst: 0, eose: 0, reqs: 0, filters: 0, closes: 0 });

export const subscriptionName = (id: string): string => id.replace(/[-:]?(?:[0-9a-f]{8,}|\d{4,}).*$/, "") || "other";

const cleanUrl = (url: string): string => String(url).replace(/\/+$/, "").replace(/^wss?:\/\//, "");

function remember(set: Set<string>, id: string, cap: number): void {
  set.add(id);
  if (set.size > cap) set.delete(set.values().next().value as string);
}

export class TrafficMeter {
  private readonly relays = new Map<string, RelayTraffic>();
  private readonly subs = new Map<string, SubTraffic>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly anywhere = new Set<string>();
  private readonly rest = new Map<string, number>();
  private readonly gatewayEvents = new Map<string, number>();
  private readonly startedAt: number;

  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  private relay(url: string): RelayTraffic {
    const key = cleanUrl(url);
    let found = this.relays.get(key);
    if (!found) { found = emptyRelay(); this.relays.set(key, found); }
    return found;
  }

  private sub(id: string): SubTraffic {
    const key = subscriptionName(id);
    let found = this.subs.get(key);
    if (!found) { found = { events: 0, bytes: 0, repeats: 0, reqs: 0 }; this.subs.set(key, found); }
    return found;
  }

  incoming(url: string, data: unknown): void {
    if (typeof data !== "string") return;
    const relay = this.relay(url);
    const bytes = Buffer.byteLength(data);
    relay.inBytes += bytes;
    if (data.startsWith("[\"EOSE\"")) { relay.eose += 1; return; }
    if (!data.startsWith("[\"EVENT\"")) return;
    let frame: [string, string, { id?: unknown }];
    try { frame = JSON.parse(data) as typeof frame; } catch { return; }
    const id = String(frame[2]?.id ?? "");
    const sub = this.sub(String(frame[1] ?? ""));
    relay.events += 1;
    relay.eventBytes += bytes;
    sub.events += 1;
    sub.bytes += bytes;
    const key = cleanUrl(url);
    let known = this.seen.get(key);
    if (!known) { known = new Set(); this.seen.set(key, known); }
    if (known.has(id)) {
      relay.repeats += 1;
      relay.repeatBytes += bytes;
      sub.repeats += 1;
    } else {
      remember(known, id, SEEN_PER_RELAY);
      if (this.anywhere.has(id)) relay.otherRelayFirst += 1;
    }
    remember(this.anywhere, id, SEEN_ANYWHERE);
  }

  outgoing(url: string, data: unknown): void {
    if (typeof data !== "string") return;
    const relay = this.relay(url);
    relay.outBytes += Buffer.byteLength(data);
    if (data.startsWith("[\"CLOSE\"")) { relay.closes += 1; return; }
    if (!data.startsWith("[\"REQ\"")) return;
    let frame: unknown[];
    try { frame = JSON.parse(data) as unknown[]; } catch { return; }
    relay.reqs += 1;
    relay.filters += Math.max(0, frame.length - 2);
    this.sub(String(frame[1] ?? "")).reqs += 1;
  }

  restCall(method: string, route: string): void {
    const key = method + " " + route.split("?")[0].replace(/(\/(?:webhooks|interactions)\/\d+\/)[^/]+/, "$1:token").replace(/\d{16,}/g, ":id").replace(/\/reactions\/[^/]+/, "/reactions/:emoji");
    this.rest.set(key, (this.rest.get(key) ?? 0) + 1);
  }

  gatewayEvent(type: string): void {
    this.gatewayEvents.set(type, (this.gatewayEvents.get(type) ?? 0) + 1);
  }

  view() {
    const top = (map: Map<string, number>) => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).slice(0, TOP));
    const total = (map: Map<string, number>) => [...map.values()].reduce((sum, value) => sum + value, 0);
    return {
      since: new Date(this.startedAt).toISOString(),
      minutes: Math.round((this.now() - this.startedAt) / 6000) / 10,
      relays: Object.fromEntries(this.relays),
      subscriptions: Object.fromEntries([...this.subs].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, TOP)),
      discordRest: { calls: total(this.rest), routes: top(this.rest) },
      discordGateway: { events: total(this.gatewayEvents), types: top(this.gatewayEvents) }
    };
  }

  samples(): MetricSample[] {
    const name = (value: string) => value.replace(/[^a-zA-Z0-9]+/g, "_");
    const fields: Array<[keyof RelayTraffic, string]> = [["inBytes", "received_bytes"], ["outBytes", "sent_bytes"], ["events", "received_events"], ["repeats", "repeated_events"], ["reqs", "requests"], ["filters", "filters"]];
    const view = this.view();
    return [
      ...[...this.relays].flatMap(([url, relay]) => fields.map(([field, label]): MetricSample => ({ name: "traffic.relay." + name(url) + "." + label, value: relay[field], kind: "counter" }))),
      { name: "traffic.discord.rest_calls", value: view.discordRest.calls, kind: "counter" },
      { name: "traffic.discord.gateway_events", value: view.discordGateway.events, kind: "counter" }
    ];
  }
}

export const trafficMeter = new TrafficMeter();
