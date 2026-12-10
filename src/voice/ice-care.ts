export const FREE_REDIALS = 3;
export const REDIAL_GAP_MS = 5000;
export const REDIAL_GAP_MAX_MS = 60000;
const TALLIED_MAX = 64;
export const PREDICTED_PORTS = 16;
export const SEQUENTIAL_STEP_MAX = 32;

interface Description { type?: string; sdp?: string }
interface Candidate { candidate?: string; usernameFragment?: string | null; sdpMid?: string | null; sdpMLineIndex?: number | null }

export interface IceStats {
  createdAt: number;
  received: string[];
  predicted: Set<string>;
}

export interface CaredPeerConnection {
  connectionState?: string;
  remoteDescription?: Description | null;
  localDescription?: Description | null;
  iceTransports?: Array<{ connection?: { checkList?: Array<{ state?: unknown }> } }>;
  addIceCandidate?: (candidate?: Candidate) => Promise<unknown>;
  setRemoteDescription?: (description: Description) => Promise<unknown>;
  zdbIce?: IceStats;
}

export function fragments(sdp: string | undefined): string[] {
  return [...String(sdp ?? "").matchAll(/^a=ice-ufrag:(\S+)/gm)].map((found) => found[1]);
}

export type PortPattern = "one" | "sequential" | "random";

export interface Prediction {
  pattern: PortPattern;
  address: string;
  ports: number[];
}

export function predictPorts(lines: string[]): Prediction {
  const seen = new Map<string, Set<number>>();
  for (const line of lines) {
    const part = line.replace(/^(a=)?candidate:/, "").split(/\s+/);
    if (String(part[2]).toLowerCase() !== "udp" || part[7] !== "srflx" || String(part[4]).includes(":")) continue;
    const ports = seen.get(part[4]) ?? new Set<number>();
    ports.add(Number(part[5]));
    seen.set(part[4], ports);
  }
  const [address, ports] = [...seen].sort((a, b) => b[1].size - a[1].size)[0] ?? ["", new Set<number>()];
  if (ports.size < 2) return { pattern: "one", address, ports: [] };
  const sorted = [...ports].sort((a, b) => a - b);
  const steps = sorted.slice(1).map((port, index) => port - sorted[index]);
  if (Math.max(...steps) > SEQUENTIAL_STEP_MAX) return { pattern: "random", address, ports: [] };
  const step = Math.min(...steps);
  const next = Array.from({ length: PREDICTED_PORTS }, (_, index) => sorted[sorted.length - 1] + step * (index + 1));
  return { pattern: "sequential", address, ports: next.filter((port) => port <= 65535) };
}

export function careForIce<T extends object>(connection: T, now: () => number = Date.now): T {
  const pc = connection as T & CaredPeerConnection;
  const stats: IceStats = { createdAt: now(), received: [], predicted: new Set() };
  pc.zdbIce = stats;
  const add = pc.addIceCandidate;
  const describe = pc.setRemoteDescription;
  if (!add || !describe) return connection;
  const note = (line: string | undefined): void => { if (line && stats.received.length < TALLIED_MAX) stats.received.push(line); };
  let described = false;
  const spray = async (): Promise<void> => {
    if (!described) return;
    const guess = predictPorts(stats.received);
    for (const port of guess.ports) {
      const target = guess.address + ":" + String(port);
      if (stats.predicted.size >= PREDICTED_PORTS) return;
      if (stats.predicted.has(target) || stats.received.some((line) => line.includes(" " + guess.address + " " + String(port) + " "))) continue;
      stats.predicted.add(target);
      await add.call(pc, { candidate: "candidate:zdb" + String(stats.predicted.size) + " 1 udp " + String(1000000 - stats.predicted.size) + " " + guess.address + " " + String(port) + " typ srflx raddr 0.0.0.0 rport 0", sdpMid: null, sdpMLineIndex: 0 })?.catch(() => undefined);
    }
  };
  pc.addIceCandidate = async (candidate?: Candidate) => {
    note(candidate?.candidate);
    const added = await add.call(pc, candidate);
    await spray();
    return added;
  };
  pc.setRemoteDescription = async (description: Description) => {
    for (const line of String(description.sdp ?? "").split(/\r?\n/)) if (line.startsWith("a=candidate:")) note(line.slice(2));
    const result = await describe.call(pc, description);
    described = true;
    await spray();
    return result;
  };
  return connection;
}

function sections(sdp: string): string[][] {
  const parts: string[][] = [[]];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) parts.push([]);
    if (line) parts[parts.length - 1].push(line);
  }
  return parts;
}

export function embedCandidates(sdp: string, gathered: string | undefined): string {
  if (!gathered) return sdp;
  const out = sections(sdp);
  const have = sections(gathered);
  const fragmentOf = (parts: string[][], index: number): string => fragments(parts[index].join("\n"))[0] ?? fragments(parts[0].join("\n"))[0] ?? "";
  for (let index = 1; index < out.length && index < have.length; index += 1) {
    if (fragmentOf(out, index) !== fragmentOf(have, index)) continue;
    const missing = have[index].filter((line) => (line.startsWith("a=candidate:") || line === "a=end-of-candidates") && !out[index].includes(line));
    out[index].push(...missing);
  }
  return out.flat().join("\r\n") + "\r\n";
}

export interface CandidateSummary {
  host: number;
  mdns: number;
  srflx: number;
  prflx: number;
  relay: number;
  v6: number;
  tcp: number;
  srflxPorts: number;
}

export function summarize(lines: string[]): CandidateSummary {
  const summary: CandidateSummary = { host: 0, mdns: 0, srflx: 0, prflx: 0, relay: 0, v6: 0, tcp: 0, srflxPorts: 0 };
  const ports = new Set<string>();
  for (const line of new Set(lines)) {
    const part = line.replace(/^(a=)?candidate:/, "").split(/\s+/);
    const [protocol, address, port, type] = [String(part[2]).toLowerCase(), String(part[4]), String(part[5]), part[7]];
    if (type !== "host" && type !== "srflx" && type !== "prflx" && type !== "relay") continue;
    summary[type] += 1;
    if (address.endsWith(".local")) summary.mdns += 1;
    if (address.includes(":")) summary.v6 += 1;
    if (protocol === "tcp") summary.tcp += 1;
    if (type === "srflx" && !address.includes(":")) ports.add(port);
  }
  summary.srflxPorts = ports.size;
  return summary;
}

export interface CaredPeer {
  pc?: CaredPeerConnection | null;
}

export interface CaredVoice {
  peers?: Map<string, CaredPeer>;
  _closePeer?(pubkey: string, ...rest: unknown[]): unknown;
  _maybeConnect?(pubkey: string, force?: boolean): void;
  _publishSignal?(to: string, type: string, data: unknown, ...rest: unknown[]): unknown;
}

export interface Attempt {
  peer: string;
  outcome: "connected" | "ended-connected" | "ended-never-connected";
  ms: number;
  state: string;
  reason: string;
  received: CandidateSummary;
  sent: CandidateSummary;
  pairs: Record<string, number>;
  portPattern: PortPattern;
  predicted: number;
}

export interface KindTotals extends CandidateSummary {
  attempts: number;
  perDestinationPorts: number;
  sequentialPorts: number;
  randomPorts: number;
  pairsSucceeded: number;
  pairsFailed: number;
  pairsOther: number;
}

export interface IceHealth {
  neverConnected: number;
  redialsDeferred: number;
  connected: KindTotals;
  failed: KindTotals;
  recent: Array<Attempt & { at: string }>;
}

const RECENT_MAX = 8;
const PAIR_SUCCEEDED = "3";
const PAIR_FAILED = "4";

function totals(): KindTotals {
  return { attempts: 0, perDestinationPorts: 0, sequentialPorts: 0, randomPorts: 0, pairsSucceeded: 0, pairsFailed: 0, pairsOther: 0, ...summarize([]) };
}

function add(into: KindTotals, attempt: Attempt): void {
  into.attempts += 1;
  for (const kind of ["host", "mdns", "srflx", "prflx", "relay", "v6", "tcp"] as const) into[kind] += attempt.received[kind];
  if (attempt.received.srflxPorts > 1) into.perDestinationPorts += 1;
  if (attempt.portPattern === "sequential") into.sequentialPorts += 1;
  if (attempt.portPattern === "random") into.randomPorts += 1;
  for (const [state, count] of Object.entries(attempt.pairs)) into[state === PAIR_SUCCEEDED ? "pairsSucceeded" : state === PAIR_FAILED ? "pairsFailed" : "pairsOther"] += count;
}

interface Watched {
  pc: CaredPeerConnection;
  since: number;
  connected: boolean;
  state: string;
  pairs: Record<string, number>;
}

function pairStates(pc: CaredPeerConnection): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const transport of pc.iceTransports ?? []) for (const pair of transport.connection?.checkList ?? []) {
    const state = String(pair.state);
    counts[state] = (counts[state] ?? 0) + 1;
  }
  return counts;
}

export class IceCare {
  private readonly watched = new Map<string, Watched>();
  private readonly failures = new Map<string, { count: number; notBefore: number }>();
  private readonly reasons = new Map<string, string>();
  redialsDeferred = 0;
  neverConnected = 0;
  private readonly connectedTotals = totals();
  private readonly failedTotals = totals();
  private readonly recent: Array<Attempt & { at: string }> = [];

  constructor(private readonly voice: () => CaredVoice | null, private readonly report: (attempt: Attempt) => void, private readonly now: () => number = Date.now) {}

  note(event: string, peer: string): void {
    this.reasons.set(peer.slice(0, 6), event);
    if (event === "reborn") for (const key of this.failures.keys()) if (key.startsWith(peer.slice(0, 6))) this.failures.delete(key);
  }

  install(voice: CaredVoice): void {
    const connect = voice._maybeConnect?.bind(voice);
    if (connect) voice._maybeConnect = (pubkey, force = false) => {
      if (!force && !voice.peers?.has(pubkey) && this.now() < (this.failures.get(pubkey)?.notBefore ?? 0)) { this.redialsDeferred += 1; return; }
      connect(pubkey, force);
    };
    const close = voice._closePeer?.bind(voice);
    if (close) voice._closePeer = (pubkey, ...rest) => {
      const entry = this.watched.get(pubkey);
      if (entry && voice.peers?.get(pubkey)?.pc === entry.pc) {
        this.observe(entry);
        this.end(pubkey, entry);
      }
      return close(pubkey, ...rest);
    };
    const publish = voice._publishSignal?.bind(voice);
    if (publish) voice._publishSignal = (to, type, data, ...rest) => {
      if (type !== "offer" && type !== "answer") return publish(to, type, data, ...rest);
      const description = data as Description;
      return publish(to, type, { type: description.type, sdp: embedCandidates(String(description.sdp ?? ""), voice.peers?.get(to)?.pc?.localDescription?.sdp) }, ...rest);
    };
  }

  private observe(entry: Watched): void {
    entry.state = String(entry.pc.connectionState);
    const pairs = pairStates(entry.pc);
    if (Object.keys(pairs).length) entry.pairs = pairs;
  }

  private attempt(pubkey: string, entry: Watched, outcome: Attempt["outcome"]): Attempt {
    const sent = String(entry.pc.localDescription?.sdp ?? "").split(/\r?\n/).filter((line) => line.startsWith("a=candidate:"));
    return { peer: pubkey.slice(0, 8), outcome, ms: this.now() - entry.since, state: entry.state, reason: this.reasons.get(pubkey.slice(0, 6)) ?? "", received: summarize(entry.pc.zdbIce?.received ?? []), sent: summarize(sent), pairs: entry.pairs, portPattern: predictPorts(entry.pc.zdbIce?.received ?? []).pattern, predicted: entry.pc.zdbIce?.predicted?.size ?? 0 };
  }

  private end(pubkey: string, entry: Watched): void {
    this.watched.delete(pubkey);
    if (!entry.connected) {
      this.neverConnected += 1;
      const count = (this.failures.get(pubkey)?.count ?? 0) + 1;
      const gap = count < FREE_REDIALS ? 0 : Math.min(REDIAL_GAP_MAX_MS, REDIAL_GAP_MS * 2 ** (count - FREE_REDIALS));
      this.failures.set(pubkey, { count, notBefore: this.now() + gap });
    }
    this.tell(this.attempt(pubkey, entry, entry.connected ? "ended-connected" : "ended-never-connected"));
    this.reasons.delete(pubkey.slice(0, 6));
  }

  private tell(attempt: Attempt): void {
    if (attempt.outcome === "connected") add(this.connectedTotals, attempt);
    if (attempt.outcome === "ended-never-connected") add(this.failedTotals, attempt);
    this.recent.push({ ...attempt, at: new Date(this.now()).toISOString() });
    if (this.recent.length > RECENT_MAX) this.recent.shift();
    this.report(attempt);
  }

  health(): IceHealth {
    return { neverConnected: this.neverConnected, redialsDeferred: this.redialsDeferred, connected: { ...this.connectedTotals }, failed: { ...this.failedTotals }, recent: [...this.recent] };
  }

  tick(): void {
    const peers = this.voice()?.peers;
    if (!peers) return;
    for (const [pubkey, entry] of [...this.watched]) if (peers.get(pubkey)?.pc !== entry.pc) this.end(pubkey, entry);
    for (const [pubkey, peer] of peers) {
      const pc = peer.pc;
      if (!pc) continue;
      const entry = this.watched.get(pubkey) ?? { pc, since: pc.zdbIce?.createdAt ?? this.now(), connected: false, state: "new", pairs: {} };
      this.watched.set(pubkey, entry);
      this.observe(entry);
      if (!entry.connected && pc.connectionState === "connected") {
        entry.connected = true;
        this.failures.delete(pubkey);
        this.tell(this.attempt(pubkey, entry, "connected"));
      }
    }
  }
}
