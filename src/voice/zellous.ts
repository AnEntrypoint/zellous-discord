import type { IceHealth } from "./ice-care.js";
import { careForIce, IceCare, type CaredVoice } from "./ice-care.js";
import { removedFromVoice } from "../live/room-rules.js";
import { whenRelaysOpen, type OpenablePool } from "./relays-open.js";
import { continueStamps, type SigningAuth } from "./stamp-floor.js";
import { BRIDGE_RELAY_QUORUM, type Config } from "../config.js";
import { deriveSecretKey, loadOrCreateSeed, publicKeyHex } from "../identity.js";
import type { Logger } from "../logger.js";
import { RtpHeader, RtpPacket } from "werift";
import { readFileSync } from "node:fs";
import { appendBounded, writeFileAtomic } from "../state-files.js";
import { join } from "node:path";
import { createNodeWireweave } from "../wireweave-node.js";
import { byteChannel, forwardCodec } from "./forward-codec.js";
import { oneRestartAtATime, type RestartingVoice } from "./restart-once.js";
import { moderatorCheck, staffOf, type PolicySource } from "./moderation.js";
import { ModerationGate, type GuestAlias, type ModeratedVoice, type ModerationPool, type ModerationView } from "./moderation-gate.js";
import { OPUS_MAX_KBPS } from "./limits.js";
import type { WireAudioTrack, WireEvent, WireEventTarget, WireForwardStatus, WirePath, WirePeerConnection, WireStat, WireVoice, Wireweave } from "../wireweave-types.js";
import { PresencePace, type PacedVoice } from "./presence-pace.js";
import { sharePresence, type PresenceFeed, type SharablePool } from "./presence-feed.js";

type VoiceListener = (event: WireEvent<Record<string, unknown>>) => void;

const PRESENCE_BURST_MS = [1000, 2000, 3000, 4500, 6500];

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

const keyCache = new Map<string, Uint8Array>();

const MAX_KEY_GRIND = 2000000;
const DIAG_MAX_BYTES = 2 * 1024 * 1024;
export const MESH_VOICE_KIND = 9;

export function voiceBridgeKey(config: Config): Uint8Array {
  const prefix = config.voiceBridgeOffererPrefix;
  const cacheKey = config.bridgeStateDir + "|" + prefix;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const seed = loadOrCreateSeed(config.bridgeStateDir);
  if (!prefix) { const plain = deriveSecretKey(seed, "zellous-voice-bridge"); keyCache.set(cacheKey, plain); return plain; }
  const path = join(config.bridgeStateDir, "voice-bridge-key.json");
  let index = -1;
  try { const stored = JSON.parse(readFileSync(path, "utf8")) as { prefix?: string; index?: number }; if (stored.prefix === prefix && Number.isInteger(stored.index)) index = Number(stored.index); } catch { index = -1; }
  if (index >= 0 && publicKeyHex(deriveSecretKey(seed, "zellous-voice-bridge:" + String(index))).startsWith(prefix)) {
    const stored = deriveSecretKey(seed, "zellous-voice-bridge:" + String(index));
    keyCache.set(cacheKey, stored);
    return stored;
  }
  for (index = 0; index < MAX_KEY_GRIND; index += 1) {
    const candidate = deriveSecretKey(seed, "zellous-voice-bridge:" + String(index));
    if (publicKeyHex(candidate).startsWith(prefix)) {
      writeFileAtomic(path, JSON.stringify({ prefix, index }));
      keyCache.set(cacheKey, candidate);
      return candidate;
    }
  }
  throw new Error("voice bridge key prefix " + prefix + " not found in " + String(MAX_KEY_GRIND) + " candidates");
}

export function voiceBridgePubkey(config: Config): string {
  return publicKeyHex(voiceBridgeKey(config));
}

interface SessionText {
  type?: string;
  sdp?: string;
}

export interface Negotiator {
  createOffer: (...args: unknown[]) => Promise<SessionText>;
  createAnswer: (...args: unknown[]) => Promise<SessionText>;
  setLocalDescription?: (description?: SessionText) => Promise<unknown>;
}

export function acceptMungedOffers<T extends Negotiator>(pc: T): T {
  const generated = new WeakMap<object, string>();
  const plain = (original: Negotiator["createOffer"]) => async (...args: unknown[]): Promise<SessionText> => {
    const description = await original.apply(pc, args);
    const copy = { type: description.type, sdp: description.sdp };
    generated.set(copy, String(description.sdp ?? ""));
    return copy;
  };
  pc.createOffer = plain(pc.createOffer);
  pc.createAnswer = plain(pc.createAnswer);
  const apply = pc.setLocalDescription;
  if (apply) pc.setLocalDescription = (description?: SessionText) => {
    const own = description ? generated.get(description) : undefined;
    return apply.call(pc, description && description.type === "offer" && own ? { type: "offer", sdp: own } : description);
  };
  return pc;
}

type ChannelMaker = (label: string, options?: unknown) => { send(data: unknown): void };

function byteChannels<T extends object>(pc: T): T {
  const target = pc as T & { createDataChannel?: ChannelMaker; ondatachannel?: unknown };
  const make = target.createDataChannel?.bind(target);
  if (make) target.createDataChannel = (label, options) => byteChannel(make(label, options));
  return pc;
}

const MESH_TICK_MS = 500;
const OUTCOMES_LOG_MS = 3600000;
const LOGGED_REASONS = new Set(["bye", "peer-replaced", "reborn", "ice-restart", "gather-stall", "route-timeout"]);
const NO_FORWARDING: WireForwardStatus = { capable: false, sending: [], hearing: [], sent: 0, received: 0, refused: 0 };

export interface ZellousVoiceState {
  channel: string | null;
  connected: boolean;
  pubkey: string;
  relays: number;
  peers: Array<{ pubkey: string; connection: string; path: WirePath["path"]; via: string | null }>;
  forwardedSources: string[];
  forwarding: WireForwardStatus;
  media: { sent: number; received: number; sequenceGaps: number; keepalive: number };
  stats: Record<string, unknown>;
}

export interface RoomView {
  room: string | null;
  policy: { bitrateKbps: number; stereo: boolean; fec: boolean } | null;
}

export interface ConnectionHealth extends IceHealth {
  library: unknown;
  paths: Array<{ pubkey: string; path: WirePath["path"]; via: string | null; why: string }>;
  noPath: Array<{ pubkey: string; why: string }>;
  forwarding: WireForwardStatus;
}

export class ZellousVoiceBridge {
  private ww: Wireweave | null = null;
  private channel: string | null = null;
  private iceCare: IceCare | null = null;
  private chain: Promise<void> = Promise.resolve();
  private sequence = Math.floor(Math.random() * 60000);
  private timestamp = Math.floor(Math.random() * 1000000);
  private lastWrite = 0;
  private readonly ssrc = Math.floor(Math.random() * 0xfffffff) + 1;
  private sent = 0;
  private received = 0;
  private sequenceGaps = 0;
  private readonly lastSequence = new Map<string, number>();
  private readonly sourceTrack = new Map<string, WireAudioTrack>();
  private readonly subscribedTracks = new WeakSet<WireAudioTrack>();
  private wiredVoice: WireVoice | null = null;
  private readonly listeners: Array<{ target: WireEventTarget<Record<string, unknown>>; name: string; handler: VoiceListener }> = [];
  private diagWriteFailures = 0;

  get diagFailures(): number {
    return this.diagWriteFailures;
  }

  private listen(target: WireEventTarget<Record<string, unknown>>, name: string, handler: VoiceListener): void {
    target.addEventListener(name, handler);
    this.listeners.push({ target, name, handler });
  }

  private unlisten(): void {
    for (const entry of this.listeners) entry.target.removeEventListener(entry.name, entry.handler);
    this.listeners.length = 0;
  }

  constructor(private readonly config: Config, private readonly serverId: string, private readonly logger: Logger, private readonly onOpus: (peerPubkey: string, opus: Buffer) => void = () => {}) {}

  private keepaliveTimer: NodeJS.Timeout | null = null;
  private meshTimer: NodeJS.Timeout | null = null;
  private moderation: ModerationGate | null = null;
  linkedBar: (pubkey: string) => "banned" | "timed-out" | null = () => null;
  presenceFeed: PresenceFeed | null = null;
  private removedFrom: string | null = null;
  private guestAliases: (channelName: string) => GuestAlias[] = () => [];

  setGuestAliases(aliases: (channelName: string) => GuestAlias[]): void {
    this.guestAliases = aliases;
  }

  moderationView(): ModerationView & { removedFrom: string | null } {
    const view = this.moderation?.view() ?? { blockedSpeakers: [], deafListeners: [], aimedAtGuests: [], suppressedFromZellous: 0, suppressedToZellous: 0 };
    return { ...view, removedFrom: this.removedFrom };
  }

  private moderate(): void {
    const voice = this.ww?.voice as unknown as ModeratedVoice | undefined;
    if (!this.moderation || !voice || !this.channel) return;
    const removed = this.moderation.selfRemoved();
    if (removed && this.removedFrom !== this.channel) {
      const channel = this.channel;
      this.removedFrom = channel;
      this.logger.warn("zellous voice bridge removed by a moderator, staying out until the room empties", { channel, reason: removed });
      void this.drop(channel);
    }
    if (removed) return;
    this.moderation.setGuests(this.guestAliases(this.channel));
    this.moderation.tick(voice);
  }

  forwardStatus(): WireForwardStatus {
    return this.ww?.voice?.forward?.status() ?? NO_FORWARDING;
  }

  noPath(): Array<{ pubkey: string; why: string }> {
    return (this.ww?.voice?.noPath?.() ?? []).map((item) => ({ pubkey: item.pubkey.slice(0, 8), why: item.why }));
  }

  private paths(): ConnectionHealth["paths"] {
    return (this.ww?.voice?.peerPaths?.() ?? []).map((item) => ({ pubkey: item.peerPubkey.slice(0, 8), path: item.path, via: item.via ? item.via.slice(0, 8) : null, why: item.why }));
  }

  private logLinkOutcomes(): void {
    const now = Date.now();
    if (now - this.outcomesLogged < OUTCOMES_LOG_MS) return;
    this.outcomesLogged = now;
    const health = this.connectionHealth();
    if (health) this.logger.info("zellous voice link outcomes", { library: health.library, noPath: health.noPath, forwarding: health.forwarding });
  }

  connectionHealth(): ConnectionHealth | null {
    const care = this.iceCare?.health();
    if (!care) return null;
    return { ...care, paths: this.paths(), forwarding: this.forwardStatus(), noPath: this.noPath(), library: (this.ww as unknown as { linkOutcomes?: () => unknown } | null)?.linkOutcomes?.() ?? null };
  }

  meshSamples(): Array<{ name: string; value: number; kind: "gauge" | "counter" }> {
    const paths = this.paths();
    const forwarding = this.forwardStatus();
    const count = (path: WirePath["path"]) => paths.filter((item) => item.path === path).length;
    return [
      ...(this.moderation?.samples() ?? []),
      { name: "voice.connections_connected", value: this.iceCare?.health().connected.attempts ?? 0, kind: "counter" },
      { name: "voice.connections_never_connected", value: this.iceCare?.neverConnected ?? 0, kind: "counter" },
      { name: "voice.connection_pairs_failed", value: this.iceCare?.health().failed.pairsFailed ?? 0, kind: "counter" },
      { name: "voice.moderation.bridge_removed", value: this.removedFrom ? 1 : 0, kind: "gauge" },
      { name: "voice.paths_direct", value: count("direct"), kind: "gauge" },
      { name: "voice.paths_forwarded", value: count("forwarded"), kind: "gauge" },
      { name: "voice.paths_turn", value: count("turn"), kind: "gauge" },
      { name: "voice.forward_frames_sent", value: forwarding.sent, kind: "counter" },
      { name: "voice.forward_frames_received", value: forwarding.received, kind: "counter" },
      { name: "voice.forward_frames_refused", value: forwarding.refused, kind: "counter" }
    ];
  }

  roomView(): RoomView {
    return { room: this.channel, policy: this.ww?.voice?._roomPolicy ?? null };
  }

  private keepalive = 0;
  private outcomesLogged = Date.now();

  private announcePresenceBurst(channelName: string): void {
    for (const delay of PRESENCE_BURST_MS) {
      const timer = setTimeout(() => {
        if (this.channel !== channelName) return;
        this.ww?.voice?._publishPresence?.("heartbeat").catch(() => undefined);
      }, delay);
      timer.unref();
    }
  }

  private startKeepalive(): void {
    if (!this.config.voiceKeepalive || this.keepaliveTimer) return;
    this.keepaliveTimer = setInterval(() => { if (this.channel && Date.now() - this.lastWrite >= 19) this.writeOpus(SILENCE_FRAME, true); }, 20);
    this.keepaliveTimer.unref();
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
  }

  writeOpus(opus: Buffer, keepalive: boolean = false): boolean {
    const track = this.ww?.voice?.localStream?.getAudioTracks?.()[0];
    if (!track || typeof track.writeRtp !== "function" || !this.channel) return false;
    if (this.moderation) {
      if (!keepalive && this.moderation.selfMuted()) { this.moderation.suppressedToZellous += 1; return false; }
      this.moderation.gateSenders(this.ww?.voice as unknown as ModeratedVoice);
    }
    const now = Date.now();
    const gap = this.lastWrite === 0 ? 20 : Math.min(now - this.lastWrite, 1000);
    this.lastWrite = now;
    this.timestamp = (this.timestamp + Math.max(1, Math.round(gap * 48))) >>> 0;
    this.sequence = (this.sequence + 1) & 0xffff;
    const header = new RtpHeader({ version: 2, payloadType: 111, sequenceNumber: this.sequence, timestamp: this.timestamp, ssrc: this.ssrc, marker: gap > 100 });
    try { track.writeRtp(new RtpPacket(header, opus)); } catch (error) {
      this.logger.warn("zellous voice write failed", { message: error instanceof Error ? error.message : String(error) });
      return false;
    }
    if (keepalive) { this.keepalive += 1; return false; }
    this.sent += 1;
    return true;
  }

  private lastLogged = "";
  private diagTimer: NodeJS.Timeout | null = null;
  private diagLast = "";
  private lastStats: Record<string, unknown> = {};

  private diag(entry: Record<string, unknown>): void {
    if (!this.config.voiceDiag) return;
    try { appendBounded(join(this.config.bridgeStateDir, "voice-diag.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n", DIAG_MAX_BYTES); } catch { this.diagWriteFailures += 1; }
  }

  private async collectStats(voice: WireVoice | undefined): Promise<void> {
    for (const [pubkey, entry] of voice?.peers?.entries?.() ?? []) {
      const pc = entry.pc ?? entry.connection;
      if (!pc || typeof pc.getStats !== "function") continue;
      const summary: Record<string, unknown> = { peer: String(pubkey).slice(0, 8), connection: pc.connectionState, ice: pc.iceConnectionState, signaling: pc.signalingState, senders: pc.getSenders?.().length ?? null, transceivers: pc.getTransceivers?.().map((t) => String(t.direction) + "/" + String(t.currentDirection ?? "")) ?? null };
      try {
        const report = await pc.getStats();
        const entries: WireStat[] = typeof report.values === "function" ? [...report.values()] : [];
        const types: Record<string, WireStat[]> = {};
        for (const stat of entries) (types[String(stat.type)] ||= []).push(stat);
        const out = (types["outbound-rtp"] ?? []).map((s) => ({ ssrc: s.ssrc, kind: s.kind, packetsSent: s.packetsSent, bytesSent: s.bytesSent }));
        const remoteIn = (types["remote-inbound-rtp"] ?? []).map((s) => ({ ssrc: s.ssrc, packetsLost: s.packetsLost, jitter: s.jitter, roundTripTime: s.roundTripTime, fractionLost: s.fractionLost }));
        const inbound = (types["inbound-rtp"] ?? []).map((s) => ({ ssrc: s.ssrc, packetsReceived: s.packetsReceived, packetsLost: s.packetsLost }));
        const pair = (types["candidate-pair"] ?? []).find((s) => s.state === "succeeded" || s.nominated);
        Object.assign(summary, { outboundRtp: out, remoteInboundRtp: remoteIn, inboundRtp: inbound, pairState: pair?.state ?? null, pairRtt: pair?.currentRoundTripTime ?? null, statTypes: Object.keys(types) });
      } catch (error) { summary.statsError = error instanceof Error ? error.message : String(error); }
      this.lastStats[String(pubkey).slice(0, 8)] = summary;
      this.diag({ k: "stats", ...summary, rtpSent: this.sent, rtpReceived: this.received });
    }
  }

  private startDiagnostics(voice: WireVoice): void {
    if (!this.config.voiceDiag || this.diagTimer) return;
    for (const name of ["peer-path", "paths", "peer-error", "removed", "signal-refused", "media-warning"]) this.listen(voice, name, (event) => this.diag({ k: name, detail: JSON.parse(JSON.stringify(event.detail ?? {}, (_key, value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 12 ? "[object]" : value)) }));
    let tick = 0;
    this.diagTimer = setInterval(() => {
      tick += 1;
      const peers = [...(voice?.peers?.entries?.() ?? [])].map(([pk, entry]) => { const pc = entry.pc ?? entry.connection; return String(pk).slice(0, 8) + ":" + String(pc?.connectionState) + "/" + String(pc?.iceConnectionState) + "/" + String(pc?.signalingState); });
      const paths = this.paths();
      const key = JSON.stringify(paths) + "|" + peers.join(",");
      if (key !== this.diagLast) { this.diagLast = key; this.diag({ k: "topology", paths, peers }); }
      if (tick % 5 === 0) void this.collectStats(voice);
    }, 1000);
    this.diagTimer.unref();
  }

  logCounters(): void {
    const states: string[] = [];
    for (const entry of this.ww?.voice?.peers?.values?.() ?? []) { const pc = entry.pc ?? entry.connection; states.push(String(pc?.connectionState) + "/" + String(pc?.iceConnectionState) + "/" + String(pc?.signalingState)); }
    const key = String(this.sent) + ":" + String(this.received) + states.join(",");
    if (key === this.lastLogged) return;
    this.lastLogged = key;
    this.logger.info("zellous voice media", { sent: this.sent, received: this.received, peers: this.ww?.voice?.peers?.size ?? null, states });
  }

  mediaCounters(): { sent: number; received: number; sequenceGaps: number; keepalive: number } {
    return { sent: this.sent, received: this.received, sequenceGaps: this.sequenceGaps, keepalive: this.keepalive };
  }

  private hear(info: { peerPubkey: string; track: WireAudioTrack }): void {
    const peer = info.peerPubkey;
    if (this.sourceTrack.get(peer) !== info.track) this.lastSequence.delete(peer);
    this.sourceTrack.set(peer, info.track);
    if (this.subscribedTracks.has(info.track)) return;
    this.subscribedTracks.add(info.track);
    this.logger.info("zellous voice peer track", { peer: peer.slice(0, 8) });
    info.track.onReceiveRtp.subscribe((packet) => {
      if (this.sourceTrack.get(peer) !== info.track) return;
      const payload: Buffer | undefined = packet?.payload;
      if (!payload || payload.length === 0) return;
      const sequence: number | undefined = packet?.header?.sequenceNumber;
      if (typeof sequence === "number") {
        const previous = this.lastSequence.get(peer);
        if (previous !== undefined) { const gap = (sequence - previous - 1) & 0xffff; if (gap > 0 && gap < 1000) this.sequenceGaps += gap; }
        if (!this.lastSequence.has(peer) && this.lastSequence.size >= 256) this.lastSequence.clear();
        this.lastSequence.set(peer, sequence);
      }
      if (this.moderation) {
        this.moderation.gateSenders(this.ww?.voice as unknown as ModeratedVoice);
        if (this.moderation.selfDeafened() || this.moderation.speakerBlock(peer) !== null) { this.moderation.suppressedFromZellous += 1; return; }
      }
      this.received += 1;
      this.onOpus(peer, Buffer.from(payload));
    });
  }

  private gateForwarding(voice: WireVoice): void {
    const mesh = voice.links?.mesh;
    if (!mesh) return;
    const multicast = mesh.multicast.bind(mesh);
    mesh.multicast = (listeners, kind, payload) => multicast(kind === MESH_VOICE_KIND && this.moderation ? this.moderation.audience(listeners) : listeners, kind, payload);
  }

  private session(): WireVoice {
    if (!this.ww) {
      this.ww = createNodeWireweave(this.config, { secretKey: voiceBridgeKey(this.config), stateSubdir: "voice-bridge", relays: this.config.nostrRelays });
      continueStamps((this.ww as unknown as { auth: SigningAuth }).auth, join(this.config.bridgeStateDir, "voice-stamp"));
    }
    const voice = this.ww.ensureVoice({ serverId: this.serverId, displayName: "Discord bridge", onAudioTrack: (info) => this.hear(info), onVideoTrack: null, bridge: true });
    if (this.wiredVoice === voice) return voice;
    this.wiredVoice = voice;
    voice.setPttMode(false);
    const roles = this.ww.roles;
    if (roles) {
      voice.roles = roles;
      roles.subscribe(this.serverId);
      roles.addEventListener("updated", () => { if (voice._qualityPending) voice._onQualityEvent?.(voice._qualityPending); this.moderation?.refresh(); });
    }
    const wire = this.ww as unknown as { policy: PolicySource; roles: { store: Map<string, { admins?: string[]; mods?: string[] }> }; pool: ModerationPool };
    sharePresence(wire.pool as unknown as SharablePool, () => this.presenceFeed);
    const moderation = new ModerationGate({
      serverId: this.serverId,
      self: voiceBridgePubkey(this.config),
      pool: wire.pool,
      mayModerate: moderatorCheck(wire.policy, this.serverId),
      staff: () => staffOf(wire.policy, this.serverId),
      serverKicked: (pubkey, joinedAt) => removedFromVoice(wire.policy.decide(this.serverId, pubkey, "voice-join", { joinedAt }).reason),
      linkedBar: (pubkey) => this.linkedBar(pubkey),
      report: (pubkey, speaker, listener) => this.logger.info("zellous voice moderation", { peer: pubkey.slice(0, 8), speaker, listener })
    });
    this.moderation = moderation;
    const observed = voice as unknown as { _onPresence(event: { pubkey: string; created_at: number; content: string }): unknown };
    const onPresence = observed._onPresence;
    observed._onPresence = (event) => { moderation.presence(event); return onPresence.call(voice, event); };
    this.listen(voice, "dbg", (event) => {
      const detail = event.detail ?? {};
      if (this.config.voiceDiag) this.diag({ k: "dbg", detail: JSON.parse(JSON.stringify(detail, (_key, value) => typeof value === "string" && value.length > 120 ? value.slice(0, 120) : value)) });
      if (LOGGED_REASONS.has(String(detail.k)) && typeof detail.peer === "string") this.iceCare?.note(String(detail.k), detail.peer);
      if (LOGGED_REASONS.has(String(detail.k)) || detail.k === "ice" || detail.k === "connect" || detail.k === "answer-fail" || detail.k === "ice-add-fail" || detail.k === "signal-drop" || detail.k === "signal-held") this.logger.info("zellous voice dbg", { k: detail.k, state: detail.state ?? null, peer: detail.peer ?? null, err: detail.err ?? detail.why ?? null });
    });
    this.listen(voice, "error", (event) => { this.logger.warn("zellous voice error", { message: String(event.detail?.message ?? "") }); });
    this.listen(voice, "peer-path", (event) => {
      const detail = event.detail ?? {};
      const entry = { peer: String(detail.peerPubkey ?? "").slice(0, 8), path: detail.path, via: detail.via ? String(detail.via).slice(0, 8) : null, why: detail.why ?? "" };
      if (detail.path === "turn") this.logger.warn("zellous voice is going through a TURN relay because no direct or forwarded path could be made", entry);
      else this.logger.info("zellous voice path", entry);
    });
    const care = new IceCare(() => this.ww?.voice as unknown as CaredVoice | null, (attempt) => this.logger.info("zellous voice connection", { ...attempt }));
    this.iceCare = care;
    voice.createPeerConnection = (configuration: Record<string, unknown>) => {
      const pc = new (globalThis as unknown as { RTCPeerConnection: new (configuration: Record<string, unknown>) => WirePeerConnection }).RTCPeerConnection({ ...configuration, iceCandidatePoolSize: 0, iceUseIpv4: true, iceUseIpv6: true, ...(this.config.voiceUdpPortRange ? { icePortRange: this.config.voiceUdpPortRange } : {}) });
      return careForIce(acceptMungedOffers(byteChannels(pc)));
    };
    voice.setCarryCodec?.(forwardCodec);
    care.install(voice as unknown as CaredVoice);
    oneRestartAtATime(voice as unknown as RestartingVoice);
    voice.setAudioSettings?.({ bitrateKbps: OPUS_MAX_KBPS, channelMode: "stereo", fec: true, incomingVideo: "low" });
    new PresencePace(voice as unknown as PacedVoice);
    if (this.meshTimer) clearInterval(this.meshTimer);
    this.meshTimer = setInterval(() => {
      try { this.iceCare?.tick(); this.moderate(); this.logLinkOutcomes(); } catch (error) { this.logger.warn("zellous voice upkeep failed", { message: error instanceof Error ? error.message : String(error) }); }
    }, MESH_TICK_MS);
    this.meshTimer.unref();
    this.startDiagnostics(voice);
    return voice;
  }

  join(channelName: string): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.channel === channelName || this.removedFrom === channelName) return;
      if (this.channel) { this.logger.warn("zellous voice bridge already serves another channel", { active: this.channel, requested: channelName }); return; }
      const voice = this.session();
      if (this.ww) await whenRelaysOpen(this.ww.pool as unknown as OpenablePool, BRIDGE_RELAY_QUORUM);
      this.moderation?.enter(channelName);
      await voice.connect(channelName, { displayName: "Discord bridge" });
      this.gateForwarding(voice);
      this.channel = channelName;
      this.startKeepalive();
      this.announcePresenceBurst(channelName);
      this.logger.info("zellous voice bridge joined", { channel: channelName, pubkey: voiceBridgePubkey(this.config) });
    }).catch((error: unknown) => { this.logger.error("zellous voice bridge join failed", { channel: channelName, message: error instanceof Error ? error.message : String(error) }); });
    return this.chain;
  }

  leave(channelName: string): Promise<void> {
    if (this.removedFrom === channelName) this.removedFrom = null;
    return this.drop(channelName);
  }

  private drop(channelName: string): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.channel !== channelName) return;
      this.stopKeepalive();
      await this.ww?.voice?.disconnect();
      this.channel = null;
      this.moderation?.exit();
      this.lastSequence.clear();
      this.sourceTrack.clear();
      this.logger.info("zellous voice bridge left", { channel: channelName });
    }).catch((error: unknown) => { this.logger.error("zellous voice bridge leave failed", { channel: channelName, message: error instanceof Error ? error.message : String(error) }); });
    return this.chain;
  }

  state(): ZellousVoiceState {
    const voice = this.ww?.voice;
    const peers: ZellousVoiceState["peers"] = [];
    for (const [pubkey, entry] of voice?.peers?.entries?.() ?? []) {
      const path = voice?.peerPath?.(pubkey);
      peers.push({ pubkey: String(pubkey).slice(0, 8), connection: String((entry.pc ?? entry.connection)?.connectionState), path: path?.path ?? "none", via: path?.via ? path.via.slice(0, 8) : null });
    }
    return { channel: this.channel, connected: this.channel !== null, pubkey: voiceBridgePubkey(this.config), relays: this.config.nostrRelays.length, peers, forwardedSources: [...(voice?.relayed?.keys?.() ?? [])].map((key: string) => String(key).slice(0, 8)), forwarding: this.forwardStatus(), media: this.mediaCounters(), stats: this.lastStats };
  }

  async close(): Promise<void> {
    if (this.channel) await this.leave(this.channel);
    if (this.diagTimer) { clearInterval(this.diagTimer); this.diagTimer = null; }
    if (this.meshTimer) { clearInterval(this.meshTimer); this.meshTimer = null; }
    this.moderation?.close();
    this.moderation = null;
    this.unlisten();
    this.lastSequence.clear();
    this.sourceTrack.clear();
    if (this.ww) this.ww.pool.disconnect();
    this.ww = null;
    this.wiredVoice = null;
  }
}
