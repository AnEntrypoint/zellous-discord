export const CONNECT_PATIENCE_MS = 20000;
export const FREE_REDIALS = 3;
export const REDIAL_GAP_MS = 5000;
export const REDIAL_GAP_MAX_MS = 60000;
export const CANDIDATE_BATCH_MS = 150;
const HELD_FRAGMENTS_MAX = 64;
const HELD_PER_FRAGMENT_MAX = 32;
const HELD_FOR_MS = 60000;
const TALLIED_MAX = 64;

interface Description { type?: string; sdp?: string }
interface Candidate { candidate?: string; usernameFragment?: string | null }

export interface IceStats {
  createdAt: number;
  received: string[];
  held: number;
  released: number;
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

export class CandidateHold {
  private readonly held = new Map<string, { at: number; list: Candidate[] }>();

  constructor(private readonly now: () => number = Date.now) {}

  keep(fragment: string, candidate: Candidate): void {
    for (const [key, entry] of this.held) if (this.now() - entry.at > HELD_FOR_MS) this.held.delete(key);
    const entry = this.held.get(fragment) ?? { at: this.now(), list: [] };
    if (entry.list.length < HELD_PER_FRAGMENT_MAX) entry.list.push(candidate);
    this.held.set(fragment, entry);
    while (this.held.size > HELD_FRAGMENTS_MAX) this.held.delete(this.held.keys().next().value as string);
  }

  take(fragment: string): Candidate[] {
    const entry = this.held.get(fragment);
    this.held.delete(fragment);
    return entry && this.now() - entry.at <= HELD_FOR_MS ? entry.list : [];
  }
}

export function careForIce<T extends object>(connection: T, hold: CandidateHold, now: () => number = Date.now): T {
  const pc = connection as T & CaredPeerConnection;
  const stats: IceStats = { createdAt: now(), received: [], held: 0, released: 0 };
  pc.zdbIce = stats;
  const add = pc.addIceCandidate;
  const describe = pc.setRemoteDescription;
  if (!add || !describe) return connection;
  const note = (line: string | undefined): void => { if (line && stats.received.length < TALLIED_MAX) stats.received.push(line); };
  pc.addIceCandidate = (candidate?: Candidate) => {
    note(candidate?.candidate);
    const fragment = candidate?.usernameFragment;
    if (candidate && fragment && !fragments(pc.remoteDescription?.sdp).includes(fragment)) {
      stats.held += 1;
      hold.keep(fragment, candidate);
      return Promise.resolve();
    }
    return add.call(pc, candidate);
  };
  pc.setRemoteDescription = async (description: Description) => {
    const result = await describe.call(pc, description);
    for (const line of String(description.sdp ?? "").split(/\r?\n/)) if (line.startsWith("a=candidate:")) note(line.slice(2));
    for (const fragment of fragments(description.sdp)) for (const candidate of hold.take(fragment)) {
      stats.released += 1;
      await add.call(pc, candidate).catch(() => undefined);
    }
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
  connectTimer?: ReturnType<typeof setTimeout> | null;
}

export interface CaredVoice {
  peers?: Map<string, CaredPeer>;
  _doIceRestart?(peer: CaredPeer, pubkey: string, actor: unknown): void;
  _maybeConnect?(pubkey: string, force?: boolean): void;
  _publishSignal?(to: string, type: string, data: unknown): unknown;
}

export interface Attempt {
  peer: string;
  outcome: "connected" | "ended-connected" | "ended-never-connected";
  ms: number;
  state: string;
  reason: string;
  received: CandidateSummary;
  sent: CandidateSummary;
  held: number;
  released: number;
  pairs: Record<string, number>;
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
  private readonly batches = new Map<string, unknown[]>();
  readonly candidates: CandidateHold;
  redialsDeferred = 0;
  restartsDeferred = 0;
  neverConnected = 0;

  constructor(private readonly voice: () => CaredVoice | null, private readonly report: (attempt: Attempt) => void, private readonly now: () => number = Date.now) {
    this.candidates = new CandidateHold(now);
  }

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
    const restart = voice._doIceRestart?.bind(voice);
    if (restart) voice._doIceRestart = (peer, pubkey, actor) => {
      const state = peer.pc?.connectionState;
      const age = this.now() - (peer.pc?.zdbIce?.createdAt ?? 0);
      if (voice.peers?.get(pubkey) === peer && (state === "new" || state === "connecting") && age < CONNECT_PATIENCE_MS) {
        this.restartsDeferred += 1;
        if (peer.connectTimer) clearTimeout(peer.connectTimer);
        peer.connectTimer = setTimeout(() => {
          peer.connectTimer = null;
          if (peer.pc?.connectionState !== "connected") voice._doIceRestart?.(peer, pubkey, actor);
        }, CONNECT_PATIENCE_MS - age);
        return;
      }
      restart(peer, pubkey, actor);
    };
    const publish = voice._publishSignal?.bind(voice);
    if (publish) voice._publishSignal = (to, type, data) => {
      if (type === "ice" && Array.isArray(data)) {
        const batch = this.batches.get(to);
        if (batch) { batch.push(...data); return undefined; }
        this.batches.set(to, [...data]);
        setTimeout(() => { const ready = this.batches.get(to); this.batches.delete(to); if (ready) void publish(to, "ice", ready); }, CANDIDATE_BATCH_MS);
        return undefined;
      }
      if (type === "offer" || type === "answer") {
        const description = data as Description;
        return publish(to, type, { type: description.type, sdp: embedCandidates(String(description.sdp ?? ""), voice.peers?.get(to)?.pc?.localDescription?.sdp) });
      }
      return publish(to, type, data);
    };
  }

  private attempt(pubkey: string, entry: Watched, outcome: Attempt["outcome"]): Attempt {
    const sent = String(entry.pc.localDescription?.sdp ?? "").split(/\r?\n/).filter((line) => line.startsWith("a=candidate:"));
    return { peer: pubkey.slice(0, 8), outcome, ms: this.now() - entry.since, state: entry.state, reason: this.reasons.get(pubkey.slice(0, 6)) ?? "", received: summarize(entry.pc.zdbIce?.received ?? []), sent: summarize(sent), held: entry.pc.zdbIce?.held ?? 0, released: entry.pc.zdbIce?.released ?? 0, pairs: entry.pairs };
  }

  private end(pubkey: string, entry: Watched): void {
    this.watched.delete(pubkey);
    if (!entry.connected) {
      this.neverConnected += 1;
      const count = (this.failures.get(pubkey)?.count ?? 0) + 1;
      const gap = count < FREE_REDIALS ? 0 : Math.min(REDIAL_GAP_MAX_MS, REDIAL_GAP_MS * 2 ** (count - FREE_REDIALS));
      this.failures.set(pubkey, { count, notBefore: this.now() + gap });
    }
    this.report(this.attempt(pubkey, entry, entry.connected ? "ended-connected" : "ended-never-connected"));
    this.reasons.delete(pubkey.slice(0, 6));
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
      entry.state = String(pc.connectionState);
      const pairs = pairStates(pc);
      if (Object.keys(pairs).length) entry.pairs = pairs;
      if (!entry.connected && pc.connectionState === "connected") {
        entry.connected = true;
        this.failures.delete(pubkey);
        this.report(this.attempt(pubkey, entry, "connected"));
      }
    }
  }
}
