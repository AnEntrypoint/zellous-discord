import type { MetricSample } from "./observability.js";

const SEEN_IDS = 8000;
const SEEN_DELIVERIES = 8000;
const TOP = 20;
const TOP_PER_RELAY = 8;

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

export interface PairTraffic {
  events: number;
  bytes: number;
  twiceForOneReq: number;
  againForNewReq: number;
  alsoElsewhere: number;
  reqs: number;
}

const emptyRelay = (): RelayTraffic => ({ inBytes: 0, outBytes: 0, events: 0, eventBytes: 0, repeats: 0, repeatBytes: 0, otherRelayFirst: 0, eose: 0, reqs: 0, filters: 0, closes: 0 });

export const subscriptionName = (id: string): string => id.replace(/[-:]?(?:[0-9a-f]{8,}|\d{4,}).*$/, "") || "other";

const cleanUrl = (url: string): string => String(url).replace(/\/+$/, "").replace(/^wss?:\/\//, "");

function remember<K>(map: Map<K, number>, key: K, value: number, cap: number): void {
  map.set(key, value);
  if (map.size > cap) map.delete(map.keys().next().value as K);
}

const shortId = (id: string): number => Number.parseInt(id.slice(0, 12), 16) || [...id.slice(0, 12)].reduce((sum, char) => sum * 31 + char.charCodeAt(0), 7);

export class TrafficMeter {
  private readonly relays = new Map<string, RelayTraffic>();
  private readonly subs = new Map<string, SubTraffic>();
  private readonly seen = new Map<number, number>();
  private readonly deliveries = new Map<string, number>();
  private readonly pairs = new Map<string, Map<string, PairTraffic>>();
  private readonly generations = new Map<string, number>();
  private readonly connections = new WeakMap<object, number>();
  private connectionCount = 0;
  private readonly relayBits = new Map<string, number>();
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

  private connection(socket: object | undefined): number {
    if (!socket) return 0;
    let found = this.connections.get(socket);
    if (found === undefined) { found = ++this.connectionCount; this.connections.set(socket, found); }
    return found;
  }

  private pair(url: string, id: string): PairTraffic {
    const key = cleanUrl(url);
    let subs = this.pairs.get(key);
    if (!subs) { subs = new Map(); this.pairs.set(key, subs); }
    const name = subscriptionName(id);
    let found = subs.get(name);
    if (!found) { found = { events: 0, bytes: 0, twiceForOneReq: 0, againForNewReq: 0, alsoElsewhere: 0, reqs: 0 }; subs.set(name, found); }
    return found;
  }

  private bit(url: string): number {
    const key = cleanUrl(url);
    let found = this.relayBits.get(key);
    if (found === undefined) { found = this.relayBits.size % 30; this.relayBits.set(key, found); }
    return 1 << found;
  }

  incoming(url: string, data: unknown, socket?: object): void {
    if (typeof data !== "string") return;
    const relay = this.relay(url);
    const bytes = Buffer.byteLength(data);
    relay.inBytes += bytes;
    if (data.startsWith("[\"EOSE\"")) { relay.eose += 1; return; }
    if (!data.startsWith("[\"EVENT\"")) return;
    let frame: [string, string, { id?: unknown }];
    try { frame = JSON.parse(data) as typeof frame; } catch { return; }
    const id = shortId(String(frame[2]?.id ?? ""));
    const subId = String(frame[1] ?? "");
    const sub = this.sub(subId);
    const pair = this.pair(url, subId);
    relay.events += 1;
    relay.eventBytes += bytes;
    sub.events += 1;
    sub.bytes += bytes;
    pair.events += 1;
    pair.bytes += bytes;
    const bit = this.bit(url);
    const mask = this.seen.get(id) ?? 0;
    const stream = this.connection(socket) + " " + subId;
    const delivery = id + " " + stream;
    const generation = this.generations.get(stream) ?? 0;
    const before = this.deliveries.get(delivery);
    if (mask & bit) {
      relay.repeats += 1;
      relay.repeatBytes += bytes;
      sub.repeats += 1;
      if (before === undefined) pair.alsoElsewhere += 1;
      else if (before === generation) pair.twiceForOneReq += 1;
      else pair.againForNewReq += 1;
    } else if (mask) relay.otherRelayFirst += 1;
    remember(this.seen, id, mask | bit, SEEN_IDS);
    remember(this.deliveries, delivery, generation, SEEN_DELIVERIES);
  }

  outgoing(url: string, data: unknown, socket?: object): void {
    if (typeof data !== "string") return;
    const relay = this.relay(url);
    relay.outBytes += Buffer.byteLength(data);
    if (data.startsWith("[\"CLOSE\"")) { relay.closes += 1; return; }
    if (!data.startsWith("[\"REQ\"")) return;
    let frame: unknown[];
    try { frame = JSON.parse(data) as unknown[]; } catch { return; }
    relay.reqs += 1;
    relay.filters += Math.max(0, frame.length - 2);
    const subId = String(frame[1] ?? "");
    this.sub(subId).reqs += 1;
    this.pair(url, subId).reqs += 1;
    const stream = this.connection(socket) + " " + subId;
    remember(this.generations, stream, (this.generations.get(stream) ?? 0) + 1, SEEN_DELIVERIES);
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
      pairs: Object.fromEntries([...this.pairs].map(([url, subs]) => [url, Object.fromEntries([...subs].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, TOP_PER_RELAY))])),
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
