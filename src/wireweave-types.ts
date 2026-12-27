import type { Event, Filter } from "nostr-tools";
import type { ZellousChannelLike } from "./mappers.js";

export interface WireDetail {
  id?: string;
  tags?: string[][];
  pubkey?: string;
  created_at?: number;
  content?: string;
  replyTo?: { id?: string } | null;
  message?: WireDetail;
  list?: WireDetail[];
  channels?: ZellousChannelLike[];
  targetId?: string;
}

export interface WireEvent<D = WireDetail> {
  detail?: D;
}

export type WireVoiceDetail = Record<string, unknown>;

export interface WireEventTarget<D = WireDetail> {
  addEventListener(name: string, listener: (event: WireEvent<D>) => void, options?: { once?: boolean }): void;
  removeEventListener(name: string, listener: (event: WireEvent<D>) => void): void;
}

export interface WirePool {
  budget?: unknown;
  autoRotate?: boolean;
  urls?: string[];
  relays?: Map<string, { ws?: { readyState: number } | null }>;
  addEventListener(name: string, listener: (event: { detail?: unknown }) => void): void;
  removeEventListener(name: string, listener: (event: { detail?: unknown }) => void): void;
  publish(event: Event): unknown;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: () => void): unknown;
  unsubscribe?(id: string): unknown;
  connect(): void;
  disconnect(): void;
}

export interface WireStat {
  [key: string]: unknown;
}

export interface WirePeerConnection {
  connectionState?: string;
  iceConnectionState?: string;
  signalingState?: string;
  getStats?(): Promise<{ values?(): Iterable<WireStat> }>;
  getSenders?(): unknown[];
  getTransceivers?(): Array<{ direction?: string; currentDirection?: string | null }>;
  createOffer: (...args: unknown[]) => Promise<{ type?: string; sdp?: string }>;
  createAnswer: (...args: unknown[]) => Promise<{ type?: string; sdp?: string }>;
}

export interface WireRtpPacket {
  payload?: Buffer;
  header?: { sequenceNumber?: number };
}

export interface WireAudioTrack {
  writeRtp?: (packet: unknown) => void;
  onReceiveRtp: { subscribe(listener: (packet: WireRtpPacket) => void): unknown };
}

export interface WirePeerEntry {
  pc?: WirePeerConnection;
  connection?: WirePeerConnection;
}

export interface WirePath {
  peerPubkey: string;
  path: "direct" | "forwarded" | "turn" | "none";
  via: string | null;
  why: string;
}

export interface WireForwardStatus {
  capable: boolean;
  sending: string[];
  hearing: string[];
  sent: number;
  received: number;
  refused: number;
}

export interface WireMesh {
  multicast(listeners: string[], kind: number, payload: Uint8Array): unknown;
}

export interface WireVoice extends WireEventTarget<WireVoiceDetail> {
  peers?: Map<string, WirePeerEntry>;
  seen?: Map<string, { at: number }>;
  links?: { mesh?: WireMesh | null };
  forward?: { status(): WireForwardStatus };
  peerPath?(peerPubkey: string): WirePath;
  peerPaths?(): WirePath[];
  noPath?(): Array<{ pubkey: string; why: string }>;
  setAudioSettings?(patch: Record<string, unknown>): unknown;
  setCarryCodec?(codec: unknown): void;
  roles?: unknown;
  _qualityPending?: unknown;
  _onQualityEvent?(event: unknown): void;
  _roomPolicy?: { bitrateKbps: number; stereo: boolean; fec: boolean } | null;
  relayed?: Map<string, unknown>;
  localStream?: { getAudioTracks?(): WireAudioTrack[] };
  _publishPresence?(action: string): Promise<unknown>;
  setPttMode(enabled: boolean): void;
  connect(channel: string, options: Record<string, unknown>): Promise<unknown>;
  disconnect(): Promise<unknown>;
  createPeerConnection?: (configuration: Record<string, unknown>) => WirePeerConnection;
}

export interface WireVoiceOptions {
  serverId: string;
  displayName: string;
  onAudioTrack: (info: { peerPubkey: string; track: WireAudioTrack }) => void;
  onVideoTrack: null;
  bridge: boolean;
}

export interface WireChannelRecord {
  id: string;
  name: string;
}

export interface Wireweave {
  pool: WirePool;
  auth: { pubkey: string; importKey(hex: string): void };
  servers: { init(): void; switchTo(serverId: string): unknown };
  channels: WireEventTarget & {
    channels?: WireChannelRecord[];
    load(serverId: string, callback: () => void): void;
    create(name: string, type: string, category: string, options: Record<string, unknown>): Promise<unknown>;
    update(id: string, data: Record<string, unknown>): Promise<unknown>;
    rename(id: string, name: string): Promise<unknown>;
    remove(id: string): Promise<unknown>;
  };
  chat: WireEventTarget & {
    deleteMessage(id: string): Promise<unknown>;
    sendTyping(): Promise<unknown>;
    updateProfile(pubkey: string, profile: Record<string, unknown>): Promise<unknown>;
  };
  reactions: WireEventTarget & { react(id: string, author: string, emoji: string): Promise<unknown> };
  presence: WireEventTarget & { set(status: string, custom: string): Promise<unknown> };
  voice?: WireVoice | null;
  roles?: WireEventTarget & { subscribe(serverId: string): void };
  voiceQuality?: { mungeRemoteOpus(sdp: string, policy: { bitrateKbps: number; stereo: boolean; fec: boolean }): string };
  ensureVoice(options: WireVoiceOptions): WireVoice;
}
