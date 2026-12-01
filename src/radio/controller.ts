import type { Event, Filter } from "nostr-tools";
import { FRAME_BYTES, FRAME_MS, RadioStream, resolveDecoder, type StreamExit } from "./decoder.js";
import { guardedGet } from "./fetch.js";
import { checkStreamUrl, type Resolver, systemResolver } from "./net.js";
import { checkRadioEvent, dTagOf, KIND_APP_DATA, RolesView, type RadioConfig } from "./schema.js";

export interface RadioPool {
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): unknown;
  unsubscribe?(id: string): unknown;
}

export interface RadioSink {
  served(): string | null;
  push(pcm: Buffer): void;
  drop(): void;
}

export interface RadioLog {
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
}

export type RadioState = "idle" | "off" | "not-served" | "starting" | "playing" | "backoff" | "failed" | "decoder-missing" | "blocked";

export interface RadioOptions {
  binary: string;
  allowPrivate: boolean;
  maxConsecutiveFailures: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  failedCooldownMs: number;
  healthyAfterMs: number;
  startupTimeoutMs: number;
  stallTimeoutMs: number;
  reconcileMs: number;
  fetchMode: "bridge" | "ffmpeg";
}

export const RADIO_DEFAULTS: RadioOptions = { binary: "ffmpeg", allowPrivate: false, maxConsecutiveFailures: 5, backoffBaseMs: 2000, backoffMaxMs: 60000, failedCooldownMs: 900000, healthyAfterMs: 10000, startupTimeoutMs: 15000, stallTimeoutMs: 10000, reconcileMs: 1000, fetchMode: "bridge" };

export interface RadioSnapshot {
  state: RadioState;
  decoder: { configured: string; found: boolean; path: string | null };
  room: string | null;
  config: { on: boolean; name: string; volume: number; urlHost: string | null; signer: string } | null;
  failures: number;
  restarts: number;
  lastError: string | null;
  framesPlayed: number;
  queuedMs: number;
  playingSinceMs: number | null;
  configuredOn: number;
  invalidConfigs: number;
}

export function applyGain(frame: Buffer, volume: number): Buffer {
  if (Math.abs(volume - 1) < 0.0001) return frame;
  const out = Buffer.alloc(frame.length);
  for (let offset = 0; offset < frame.length; offset += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(frame.readInt16LE(offset) * volume))), offset);
  return out;
}

interface Winner { roomId: string; signer: string; createdAt: number; config: RadioConfig; key: string }

export class RadioController {
  private readonly roles: RolesView;
  private readonly events = new Map<string, Map<string, Event>>();
  private winners = new Map<string, Winner>();
  private stream: RadioStream | null = null;
  private streamKey = "";
  private streamRoom = "";
  private blockedKey = "";
  private streamStartedAt = 0;
  private playingSince: number | null = null;
  private state: RadioState = "idle";
  private failures = 0;
  private restarts = 0;
  private framesPlayed = 0;
  private lastError: string | null = null;
  private retryAt = 0;
  private failedAt = 0;
  private failedKey = "";
  private reconcileTimer: NodeJS.Timeout | null = null;
  private pacer: NodeJS.Timeout | null = null;
  private nextDue = 0;
  private subscribed = "";
  onRoles: () => void = () => undefined;
  private busy = false;
  private blockedReason: string | null = null;
  private stopped = false;

  constructor(
    private readonly pool: RadioPool,
    private readonly serverId: string,
    private readonly rooms: () => Map<string, string>,
    private readonly sink: RadioSink,
    private readonly log: RadioLog,
    private readonly options: RadioOptions = RADIO_DEFAULTS,
    private readonly clock: () => number = Date.now,
    private readonly resolver: Resolver = systemResolver
  ) {
    this.roles = new RolesView(serverId);
  }

  start(): void {
    this.pool.subscribe("zdb-roles-" + this.serverId, [{ kinds: [KIND_APP_DATA], "#d": ["zellous-roles:" + this.serverId] }], (event) => { if (this.roles.apply(event)) { this.recompute(); this.onRoles(); } });
    this.attach();
    this.reconcileTimer = setInterval(() => { this.attach(); void this.reconcile(); }, this.options.reconcileMs);
    this.reconcileTimer.unref();
  }

  private attach(): void {
    const ids = [...this.rooms().keys()].sort();
    const key = ids.join(",");
    if (ids.length === 0 || key === this.subscribed) return;
    this.subscribed = key;
    this.pool.unsubscribe?.("zdb-radio-" + this.serverId);
    this.pool.subscribe("zdb-radio-" + this.serverId, [{ kinds: [KIND_APP_DATA], "#d": ids.map((id) => "zellous-radio:" + id) }], (event) => this.observe(event));
  }

  observe(event: Event): boolean {
    const d = dTagOf(event);
    if (event.kind !== KIND_APP_DATA || !d?.startsWith("zellous-radio:")) return false;
    const roomId = d.slice("zellous-radio:".length);
    if (!this.rooms().has(roomId)) return false;
    const bySigner = this.events.get(roomId) ?? new Map<string, Event>();
    const previous = bySigner.get(event.pubkey);
    if (previous && (previous.created_at > event.created_at || (previous.created_at === event.created_at && previous.id <= event.id))) return false;
    bySigner.set(event.pubkey, event);
    this.events.set(roomId, bySigner);
    this.recompute();
    return true;
  }

  rolesChanged(): void {
    this.recompute();
  }

  roleView(): RolesView {
    return this.roles;
  }

  private recompute(): void {
    const next = new Map<string, Winner>();
    const rooms = this.rooms();
    for (const [roomId, bySigner] of this.events) {
      for (const event of bySigner.values()) {
        const verdict = checkRadioEvent(event, this.serverId, rooms, this.roles, Math.floor(this.clock() / 1000));
        if (!verdict.ok) continue;
        const current = next.get(roomId);
        if (!current || verdict.createdAt > current.createdAt || (verdict.createdAt === current.createdAt && verdict.signer > current.signer)) next.set(roomId, { roomId, signer: verdict.signer, createdAt: verdict.createdAt, config: verdict.config, key: event.id });
      }
    }
    this.winners = next;
  }

  invalidConfigs(): number {
    return [...this.winners.values()].filter((winner) => winner.config.on && winner.config.url === "").length;
  }

  configuredOn(): number {
    return [...this.winners.values()].filter((winner) => winner.config.on && winner.config.url !== "").length;
  }

  private servedWinner(): { winner: Winner | null; roomId: string | null } {
    const name = this.sink.served();
    if (!name) return { winner: null, roomId: null };
    for (const [roomId, roomName] of this.rooms()) if (roomName === name) return { winner: this.winners.get(roomId) ?? null, roomId };
    return { winner: null, roomId: null };
  }

  async reconcile(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try { await this.step(); } finally { this.busy = false; }
  }

  private async step(): Promise<void> {
    const now = this.clock();
    const { winner, roomId } = this.servedWinner();
    const wantKey = winner && winner.config.on && winner.config.url !== "" ? roomId + "|" + winner.config.url : "";
    if (this.stream && (wantKey === "" || wantKey !== this.streamKey)) await this.stopStream(wantKey === "" ? "RADIO_OFF_OR_NOT_SERVED" : "CONFIG_CHANGED");
    if (wantKey === "") {
      this.state = !roomId ? (this.configuredOn() > 0 ? "not-served" : "idle") : winner ? "off" : "idle";
      if (!roomId && this.configuredOn() === 0) this.state = "idle";
      return;
    }
    if (this.stream) return;
    if (!resolveDecoder(this.options.binary)) { this.state = "decoder-missing"; this.lastError = "RADIO_DECODER_MISSING"; return; }
    if (this.state === "failed") {
      if (wantKey === this.failedKey && now - this.failedAt < this.options.failedCooldownMs) return;
      this.failures = Math.max(0, this.options.maxConsecutiveFailures - 1);
    }
    if (this.state === "backoff" && now < this.retryAt) return;
    if (this.state === "blocked" && wantKey === this.blockedKey && now < this.retryAt) return;
    const blocked = await checkStreamUrl(winner!.config.url, this.options.allowPrivate, this.resolver);
    if (this.stopped) return;
    if (blocked) { this.state = "blocked"; this.blockedReason = blocked; this.blockedKey = wantKey; this.retryAt = now + 30000; this.lastError = blocked; return; }
    this.blockedReason = null;
    this.launch(winner!, wantKey, roomId!);
  }

  private launch(winner: Winner, key: string, roomId: string): void {
    const binary = resolveDecoder(this.options.binary);
    if (!binary || this.stopped) return;
    const stream = new RadioStream({ binary, url: winner.config.url, startupTimeoutMs: this.options.startupTimeoutMs, stallTimeoutMs: this.options.stallTimeoutMs, highWaterBytes: FRAME_BYTES * 100, lowWaterBytes: FRAME_BYTES * 40, input: this.options.fetchMode === "bridge" ? () => guardedGet(winner.config.url, { allowPrivate: this.options.allowPrivate, connectTimeoutMs: 10000, maxRedirects: 4 }) : undefined });
    this.stream = stream;
    this.streamKey = key;
    this.streamRoom = roomId;
    this.streamStartedAt = this.clock();
    this.playingSince = null;
    this.state = "starting";
    this.restarts += 1;
    this.log.info("radio stream starting", { host: safeHost(winner.config.url), restarts: this.restarts, signer: winner.signer.slice(0, 8) });
    void stream.start().then((exit) => this.onExit(stream, exit, key));
    this.nextDue = this.clock() + FRAME_MS;
    if (!this.pacer) { this.pacer = setInterval(() => this.pace(), FRAME_MS / 2); this.pacer.unref(); }
  }

  private pace(): void {
    const stream = this.stream;
    if (!stream) return;
    const now = this.clock();
    if (now < this.nextDue) return;
    if (now - this.nextDue > 100) this.nextDue = now;
    this.nextDue += FRAME_MS;
    const frame = stream.nextFrame();
    if (!frame) return;
    const winner = this.winners.get(this.streamRoom);
    this.sink.push(applyGain(frame, winner?.config.on ? winner.config.volume : 0));
    this.framesPlayed += 1;
    if (this.state === "starting") { this.state = "playing"; this.playingSince = now; }
  }

  private onExit(stream: RadioStream, exit: StreamExit, key: string): void {
    if (this.stream !== stream) return;
    const healthy = this.playingSince !== null && this.clock() - this.playingSince >= this.options.healthyAfterMs;
    this.stream = null;
    this.playingSince = null;
    this.sink.drop();
    this.stopPacer();
    if (this.stopped) return;
    if (healthy) this.failures = 0;
    this.failures += 1;
    this.lastError = exit.reason + (stream.lastStderr() ? ": " + stream.lastStderr().replace(/\s+/g, " ").slice(0, 120) : "");
    this.log.warn("radio stream ended", { reason: exit.reason, code: exit.code, bytes: exit.bytes, failures: this.failures });
    if (this.failures >= this.options.maxConsecutiveFailures) {
      this.state = "failed";
      this.failedAt = this.clock();
      this.failedKey = key;
      this.log.warn("radio stream failed permanently until reconfigured or cooled down", { failures: this.failures });
      return;
    }
    this.state = "backoff";
    this.retryAt = this.clock() + Math.min(this.options.backoffBaseMs * 2 ** (this.failures - 1), this.options.backoffMaxMs);
  }

  private stopPacer(): void {
    if (this.pacer) clearInterval(this.pacer);
    this.pacer = null;
  }

  private async stopStream(reason: string): Promise<void> {
    const stream = this.stream;
    if (!stream) return;
    this.stream = null;
    this.playingSince = null;
    this.stopPacer();
    this.sink.drop();
    await stream.stop(reason);
    this.state = "off";
    this.failures = 0;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = null;
    await this.stopStream("SERVICE_STOP");
    this.sink.drop();
  }

  features(): string[] {
    const out: string[] = [];
    if (this.configuredOn() > 0 && !resolveDecoder(this.options.binary)) out.push("radio-decoder-missing");
    if (this.state === "failed") out.push("radio-stream-failed");
    if (this.invalidConfigs() > 0) out.push("radio-config-invalid");
    return out;
  }

  snapshot(): RadioSnapshot {
    const { winner, roomId } = this.servedWinner();
    const found = resolveDecoder(this.options.binary);
    return {
      state: this.state,
      decoder: { configured: this.options.binary, found: found !== null, path: found },
      room: roomId,
      config: winner ? { on: winner.config.on, name: winner.config.name, volume: winner.config.volume, urlHost: winner.config.url ? safeHost(winner.config.url) : null, signer: winner.signer.slice(0, 8) } : null,
      failures: this.failures,
      restarts: this.restarts,
      lastError: this.lastError,
      framesPlayed: this.framesPlayed,
      queuedMs: this.stream ? Math.round(this.stream.queuedBytes() / FRAME_BYTES * FRAME_MS) : 0,
      playingSinceMs: this.playingSince === null ? null : this.clock() - this.playingSince,
      configuredOn: this.configuredOn(),
      invalidConfigs: this.invalidConfigs()
    };
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "radio.playing", value: this.state === "playing" ? 1 : 0, kind: "gauge" },
      { name: "radio.configured_on", value: this.configuredOn(), kind: "gauge" },
      { name: "radio.config_invalid", value: this.invalidConfigs(), kind: "gauge" },
      { name: "radio.decoder_missing", value: this.features().includes("radio-decoder-missing") ? 1 : 0, kind: "gauge" },
      { name: "radio.stream_failed", value: this.state === "failed" ? 1 : 0, kind: "gauge" },
      { name: "radio.restarts", value: this.restarts, kind: "counter" },
      { name: "radio.consecutive_failures", value: this.failures, kind: "gauge" },
      { name: "radio.frames", value: this.framesPlayed, kind: "counter" }
    ];
  }

  blocked(): string | null {
    return this.blockedReason;
  }
}

function safeHost(url: string): string | null {
  try { return new URL(url).host; } catch { return null; }
}
