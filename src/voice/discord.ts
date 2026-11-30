import { PassThrough, Transform, type Readable } from "node:stream";
import OpusScript from "opusscript";
import { EnergyMeter, type EnergySnapshot } from "./energy.js";
import { AudioPlayerStatus, EndBehaviorType, NoSubscriberBehavior, StreamType, VoiceConnectionStatus, createAudioPlayer, createAudioResource, entersState, joinVoiceChannel, type AudioPlayer, type VoiceConnection } from "@discordjs/voice";
import { Client, GatewayIntentBits } from "discord.js";
import type { Config } from "../config.js";
import { discordFetch } from "../discord-rest.js";
import { FrameClock, ssrcFor } from "./frame-clock.js";
import { SpeakingDetector } from "../guests/speaking.js";
import type { VoiceFrame } from "../types.js";

interface VoiceConnectionLike {
  state: { status: string };
  on(event: string, listener: () => void): unknown;
  subscribe(player: AudioPlayer): unknown;
  destroy(): void;
  receiver: { subscribe(userId: string, options: { end: { behavior: EndBehaviorType.Manual } }): Readable };
}

function waitForState(connection: VoiceConnectionLike, status: VoiceConnectionStatus, timeoutMs: number): Promise<unknown> {
  return entersState(connection as VoiceConnection, status, timeoutMs);
}

interface DiscordVoiceSession {
  client: Client;
  connection: VoiceConnectionLike;
  player: AudioPlayer;
  stream: PassThrough;
  played: EnergyMeter;
  userId: string;
  identity: string;
  channelId: string;
  humanUserIds: Set<string>;
  guildId: string;
  tap: Transform | null;
  subscriptions: Map<string, { stream: Readable; onFrame: (frame: VoiceFrame) => void }>;
  closing: boolean;
  reconnectTimer: NodeJS.Timeout | null;
  reconnectAttempts: number;
  reconnects: number;
}

export const playbackCounters = { decodeErrors: 0 };

function openPlayback(session: { player: AudioPlayer; stream: PassThrough; played: EnergyMeter; tap?: Transform | null }): void {
  const retiredInput = session.stream;
  const retiredTap = session.tap ?? null;
  const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const input = new PassThrough({ objectMode: true, highWaterMark: 16 });
  const tap = new Transform({
    objectMode: true,
    transform(chunk: Buffer, _encoding, done) {
      try { session.played.observe(decoder.decode(chunk)); } catch { playbackCounters.decodeErrors += 1; }
      done(null, chunk);
    },
    destroy(error, done) { decoder.delete(); done(error); }
  });
  input.pipe(tap);
  session.stream = input;
  session.tap = tap;
  session.player.play(createAudioResource(tap, { inputType: StreamType.Opus }));
  retiredInput.unpipe();
  retiredInput.destroy();
  retiredTap?.destroy();
}

function newPlayer(): AudioPlayer {
  return createAudioPlayer({ behaviors: { maxMissedFrames: Number.MAX_SAFE_INTEGER, noSubscriber: NoSubscriberBehavior.Play } });
}

export interface VoiceJoinResult {
  identity: string;
  botUserId: string;
  channelId: string;
  moved: boolean;
  shared: boolean;
}

function isSnowflake(value: string): boolean {
  return /^[0-9]{17,20}$/.test(value);
}

export class DiscordVoicePool {
  private readonly sessions = new Map<string, DiscordVoiceSession>();
  private readonly clients = new Map<number, Client>();

  private usableIndexes: number[] | null = null;
  private unverified = 0;
  private reprobeTimer: NodeJS.Timeout | null = null;
  reprobeMs = 5 * 60 * 1000;
  probeBackoffMs = 500;
  private invalidIndexes: number[] = [];
  private duplicateIndexes: number[] = [];

  onEvent: (event: string, detail: Record<string, unknown>) => void = () => undefined;
  onSpeaking: (userId: string, speaking: boolean) => void = () => undefined;
  private readonly speaking = new SpeakingDetector((userId, on) => this.onSpeaking(userId, on));
  private speakingTimer: NodeJS.Timeout | null = null;
  reconnectBaseMs = 2000;
  reconnectMaxMs = 30000;

  constructor(private readonly config: Config) {}

  async connect(client: Client, guildId: string, channelId: string, timeoutMs: number): Promise<VoiceConnectionLike> {
    const guild = await client.guilds.fetch(guildId);
    await guild.channels.fetch(channelId);
    const connection = joinVoiceChannel({ channelId, guildId, adapterCreator: guild.voiceAdapterCreator, selfMute: false, selfDeaf: false });
    try {
      await waitForState(connection, VoiceConnectionStatus.Ready, timeoutMs);
    } catch (error) {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      throw error;
    }
    return connection;
  }

  private newSession(client: Client, connection: VoiceConnectionLike, identity: string, guildId: string, channelId: string, humans: Set<string>): DiscordVoiceSession {
    const session: DiscordVoiceSession = { client, connection, player: newPlayer(), stream: new PassThrough({ objectMode: true }), played: new EnergyMeter(this.config.voiceProbeHz), userId: String(client.user?.id ?? ""), identity, channelId, humanUserIds: humans, guildId, tap: null, subscriptions: new Map(), closing: false, reconnectTimer: null, reconnectAttempts: 0, reconnects: 0 };
    openPlayback(session);
    connection.subscribe(session.player);
    this.watch(session, connection);
    this.sessions.set(identity, session);
    return session;
  }

  private watch(session: DiscordVoiceSession, connection: VoiceConnectionLike): void {
    connection.on(VoiceConnectionStatus.Disconnected, () => {
      if (session.closing || session.connection !== connection) return;
      Promise.race([waitForState(connection, VoiceConnectionStatus.Signalling, 5000), waitForState(connection, VoiceConnectionStatus.Connecting, 5000)]).catch(() => {
        if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      });
    });
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      if (session.closing || session.connection !== connection) return;
      this.onEvent("voice connection lost", { identity: session.identity, channelId: session.channelId });
      this.scheduleReconnect(session);
    });
  }

  private scheduleReconnect(session: DiscordVoiceSession): void {
    if (session.closing || session.reconnectTimer) return;
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(session.reconnectAttempts, 10));
    session.reconnectTimer = setTimeout(() => { session.reconnectTimer = null; void this.reconnect(session); }, delay);
    session.reconnectTimer.unref();
  }

  private async reconnect(session: DiscordVoiceSession): Promise<void> {
    if (session.closing) return;
    try {
      const connection = await this.connect(session.client, session.guildId, session.channelId, 15000);
      if (session.closing) { connection.destroy(); return; }
      session.connection = connection;
      session.reconnectAttempts = 0;
      session.reconnects += 1;
      connection.subscribe(session.player);
      this.watch(session, connection);
      for (const [userId, entry] of [...session.subscriptions.entries()]) this.attach(session, userId, entry.onFrame);
      this.onEvent("voice connection restored", { identity: session.identity, channelId: session.channelId, reconnects: session.reconnects });
    } catch (error) {
      session.reconnectAttempts += 1;
      this.onEvent("voice reconnect failed", { identity: session.identity, attempt: session.reconnectAttempts, message: error instanceof Error ? error.message : String(error) });
      this.scheduleReconnect(session);
    }
  }

  private closeSession(session: DiscordVoiceSession): void {
    session.closing = true;
    if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
    for (const entry of session.subscriptions.values()) entry.stream.destroy();
    session.subscriptions.clear();
    session.stream.end();
    session.player.stop(true);
    if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) session.connection.destroy();
    session.stream.unpipe();
    session.stream.destroy();
    session.tap?.destroy();
    this.sessions.delete(session.identity);
  }

  async probe(): Promise<{ usable: number; invalid: number; duplicate: number }> {
    const seen = new Set<string>();
    const usable: number[] = [];
    const invalid: number[] = [];
    const duplicate: number[] = [];
    let unverified = 0;
    for (let index = 0; index < this.config.voiceTokens.length; index += 1) {
      try {
        const response = await discordFetch(this.config.voiceTokens[index].reveal(), "GET", "/users/@me", undefined, { attempts: 3, backoffMs: this.probeBackoffMs });
        if (response.status === 401 || response.status === 403) { invalid.push(index); continue; }
        if (!response.ok) { usable.push(index); unverified += 1; continue; }
        const body = await response.json() as { id?: string };
        const id = String(body.id ?? "");
        if (id && seen.has(id)) { duplicate.push(index); continue; }
        if (id) seen.add(id);
        usable.push(index);
      } catch { usable.push(index); unverified += 1; }
    }
    this.unverified = unverified;
    this.scheduleReprobe();
    this.usableIndexes = usable;
    this.invalidIndexes = invalid;
    this.duplicateIndexes = duplicate;
    return { usable: usable.length, invalid: invalid.length, duplicate: duplicate.length };
  }

  private scheduleReprobe(): void {
    if (this.reprobeTimer) { clearTimeout(this.reprobeTimer); this.reprobeTimer = null; }
    if (this.unverified === 0) return;
    this.reprobeTimer = setTimeout(() => { this.reprobeTimer = null; void this.probe().catch(() => undefined); }, this.reprobeMs);
    this.reprobeTimer.unref();
  }

  unverifiedCount(): number {
    return this.unverified;
  }

  usableCount(): number | null {
    return this.usableIndexes ? this.usableIndexes.length : null;
  }

  invalidIdentityCount(): number {
    return this.invalidIndexes.length + this.duplicateIndexes.length;
  }

  private candidateIndexes(): number[] {
    if (this.usableIndexes) return this.usableIndexes;
    return Array.from({ length: this.config.voiceTokens.length }, function(_, index) { return index; });
  }

  capacity(): number {
    return this.config.voiceTokens.length;
  }

  private async clientFor(index: number): Promise<Client> {
    const existing = this.clients.get(index);
    if (existing) return existing;
    const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    await client.login(this.config.voiceTokens[index].reveal());
    this.clients.set(index, client);
    return client;
  }

  private sessionFor(humanUserId: string): DiscordVoiceSession | undefined {
    for (const session of this.sessions.values()) if (session.humanUserIds.has(humanUserId)) return session;
    return undefined;
  }

  private sessionIn(channelId: string): DiscordVoiceSession | undefined {
    for (const session of this.sessions.values()) if (session.channelId === channelId) return session;
    return undefined;
  }

  private freeIndex(): number {
    for (const index of this.candidateIndexes()) if (!this.sessions.has("voice-bot-" + String(index + 1))) return index;
    return -1;
  }

  private joinChain: Promise<unknown> = Promise.resolve();

  join(guildId: string, channelId: string, humanUserId: string, onFrame: (identity: string, frame: VoiceFrame) => void): Promise<VoiceJoinResult | null> {
    const run = this.joinChain.then(() => this.joinNow(guildId, channelId, humanUserId, onFrame));
    this.joinChain = run.catch(() => undefined);
    return run;
  }

  private async joinNow(guildId: string, channelId: string, humanUserId: string, onFrame: (identity: string, frame: VoiceFrame) => void): Promise<VoiceJoinResult | null> {
    const current = this.sessionFor(humanUserId);
    if (current && current.channelId === channelId) return { identity: current.identity, botUserId: current.userId, channelId, moved: false, shared: current.humanUserIds.size > 1 };
    if (current) this.leave(humanUserId);
    const shared = this.sessionIn(channelId);
    if (shared) {
      shared.humanUserIds.add(humanUserId);
      if (isSnowflake(humanUserId)) this.subscribe(shared.identity, humanUserId, function(frame: VoiceFrame) { onFrame(shared.identity, frame); });
      return { identity: shared.identity, botUserId: shared.userId, channelId, moved: Boolean(current), shared: shared.humanUserIds.size > 1 };
    }
    const index = this.freeIndex();
    if (index < 0) return null;
    const identity = "voice-bot-" + String(index + 1);
    let client: Client;
    try { client = await this.clientFor(index); } catch (error) {
      if (this.usableIndexes) this.usableIndexes = this.usableIndexes.filter(function(candidate) { return candidate !== index; });
      this.invalidIndexes.push(index);
      throw error;
    }
    const connection = await this.connect(client, guildId, channelId, 15000);
    const session = this.newSession(client, connection, identity, guildId, channelId, new Set([humanUserId]));
    if (isSnowflake(humanUserId)) this.subscribe(identity, humanUserId, function(frame: VoiceFrame) { onFrame(identity, frame); });
    return { identity, botUserId: session.userId, channelId, moved: Boolean(current), shared: false };
  }

  async start(guildId: string, channelId: string): Promise<void> {
    for (let index = 0; index < this.config.voiceTokens.length; index += 1) {
      const identity = "voice-bot-" + String(index + 1);
      const client = await this.clientFor(index);
      const connection = await this.connect(client, guildId, channelId, 10000);
      this.newSession(client, connection, identity, guildId, channelId, new Set<string>());
    }
  }

  leave(humanUserId: string): string | null {
    const session = this.sessionFor(humanUserId);
    if (!session) return null;
    session.humanUserIds.delete(humanUserId);
    const subscription = session.subscriptions.get(humanUserId);
    if (subscription) { subscription.stream.destroy(); session.subscriptions.delete(humanUserId); }
    this.speaking.forget(humanUserId);
    if (session.humanUserIds.size > 0) return null;
    this.closeSession(session);
    return session.identity;
  }

  subscribe(identity: string, userId: string, onFrame: (frame: VoiceFrame) => void): void {
    const session = this.sessions.get(identity);
    if (!session) return;
    this.attach(session, userId, onFrame);
  }

  private attach(session: DiscordVoiceSession, userId: string, onFrame: (frame: VoiceFrame) => void): void {
    session.subscriptions.get(userId)?.stream.destroy();
    const opus = session.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    session.subscriptions.set(userId, { stream: opus, onFrame });
    const clock = new FrameClock(ssrcFor(userId));
    if (!this.speakingTimer) { this.speakingTimer = setInterval(() => this.speaking.sweep(), 100); this.speakingTimer.unref(); }
    opus.on("data", (packet: Buffer) => {
      this.speaking.packet(userId, packet.length);
      onFrame({
        voiceId: userId,
        direction: "discord-to-zellous",
        opusPayload: packet.toString("base64"),
        ...clock.next(),
        sampleRate: 48000,
        channels: 2,
        codec: "opus",
        marker: false
      });
    });
  }

  send(identity: string, frame: VoiceFrame): boolean {
    const session = this.sessions.get(identity);
    if (!session || session.closing || session.connection.state.status !== VoiceConnectionStatus.Ready) return false;
    if (session.player.state.status === AudioPlayerStatus.Idle || session.stream.destroyed || session.stream.writableEnded) openPlayback(session);
    if (session.stream.writableLength >= 12) return false;
    session.stream.write(Buffer.from(frame.opusPayload, "base64"));
    return true;
  }

  userIds(): string[] {
    return Array.from(this.sessions.values()).map((session) => session.userId);
  }

  identityIn(channelId: string): string | null {
    return this.sessionIn(channelId)?.identity ?? null;
  }

  playedEnergy(): Record<string, EnergySnapshot> {
    const out: Record<string, EnergySnapshot> = {};
    for (const session of this.sessions.values()) out[session.identity] = session.played.snapshot();
    return out;
  }

  playerStatuses(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const session of this.sessions.values()) out[session.identity] = String(session.player.state.status);
    return out;
  }

  readyCount(): number {
    let ready = 0;
    for (const session of this.sessions.values()) if (!session.closing && session.connection.state.status === VoiceConnectionStatus.Ready) ready += 1;
    return ready;
  }

  identities(): string[] {
    return Array.from(this.sessions.keys());
  }

  boundIdentities(): Array<{ identity: string; botUserId: string; channelId: string; humanUserIds: string[]; connection: string; reconnects: number }> {
    return Array.from(this.sessions.values()).map((session) => ({ identity: session.identity, botUserId: session.userId, channelId: session.channelId, humanUserIds: [...session.humanUserIds], connection: String(session.connection.state.status), reconnects: session.reconnects }));
  }

  async close(): Promise<void> {
    if (this.reprobeTimer) { clearTimeout(this.reprobeTimer); this.reprobeTimer = null; }
    this.unverified = 0;
    for (const session of [...this.sessions.values()]) this.closeSession(session);
    this.sessions.clear();
    for (const client of this.clients.values()) client.destroy();
    this.clients.clear();
  }
}
