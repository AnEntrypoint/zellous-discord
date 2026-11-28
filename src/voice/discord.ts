import { PassThrough, Transform } from "node:stream";
import OpusScript from "opusscript";
import { EnergyMeter, type EnergySnapshot } from "./energy.js";
import { AudioPlayerStatus, EndBehaviorType, NoSubscriberBehavior, StreamType, VoiceConnectionStatus, createAudioPlayer, createAudioResource, entersState, joinVoiceChannel } from "@discordjs/voice";
import { Client, GatewayIntentBits } from "discord.js";
import type { Config } from "../config.js";
import type { VoiceFrame } from "../types.js";

interface DiscordVoiceSession {
  client: Client;
  connection: any;
  player: any;
  stream: PassThrough;
  played: EnergyMeter;
  userId: string;
  identity: string;
  channelId: string;
  humanUserIds: Set<string>;
}

function openPlayback(session: { player: any; stream: PassThrough; played: EnergyMeter }): void {
  const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const input = new PassThrough({ objectMode: true, highWaterMark: 16 });
  const tap = new Transform({
    objectMode: true,
    transform(chunk: Buffer, _encoding, done) {
      try { session.played.observe(decoder.decode(chunk)); } catch {}
      done(null, chunk);
    },
    destroy(error, done) { decoder.delete(); done(error); }
  });
  input.pipe(tap);
  session.stream = input;
  session.player.play(createAudioResource(tap, { inputType: StreamType.Opus }));
}

function newPlayer(): any {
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
  private invalidIndexes: number[] = [];
  private duplicateIndexes: number[] = [];

  constructor(private readonly config: Config) {}

  async probe(): Promise<{ usable: number; invalid: number; duplicate: number }> {
    const seen = new Set<string>();
    const usable: number[] = [];
    const invalid: number[] = [];
    const duplicate: number[] = [];
    for (let index = 0; index < this.config.voiceTokens.length; index += 1) {
      try {
        const response = await fetch("https://discord.com/api/v10/users/@me", { headers: { Authorization: "Bot " + this.config.voiceTokens[index].reveal() }, signal: AbortSignal.timeout(10000) });
        if (response.status === 401 || response.status === 403) { invalid.push(index); continue; }
        if (!response.ok) { usable.push(index); continue; }
        const body = await response.json() as { id?: string };
        const id = String(body.id ?? "");
        if (id && seen.has(id)) { duplicate.push(index); continue; }
        if (id) seen.add(id);
        usable.push(index);
      } catch { usable.push(index); }
    }
    this.usableIndexes = usable;
    this.invalidIndexes = invalid;
    this.duplicateIndexes = duplicate;
    return { usable: usable.length, invalid: invalid.length, duplicate: duplicate.length };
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
    const guild = await client.guilds.fetch(guildId);
    await guild.channels.fetch(channelId);
    const connection = joinVoiceChannel({ channelId, guildId, adapterCreator: guild.voiceAdapterCreator, selfMute: false, selfDeaf: false });
    await entersState(connection, VoiceConnectionStatus.Ready, 15000);
    const player = newPlayer();
    const session: DiscordVoiceSession = { client, connection, player, stream: new PassThrough({ objectMode: true }), played: new EnergyMeter(this.config.voiceProbeHz), userId: String(client.user?.id ?? ""), identity, channelId, humanUserIds: new Set([humanUserId]) };
    openPlayback(session);
    connection.subscribe(player);
    this.sessions.set(identity, session);
    if (isSnowflake(humanUserId)) this.subscribe(identity, humanUserId, function(frame: VoiceFrame) { onFrame(identity, frame); });
    return { identity, botUserId: session.userId, channelId, moved: Boolean(current), shared: false };
  }

  async start(guildId: string, channelId: string): Promise<void> {
    for (let index = 0; index < this.config.voiceTokens.length; index += 1) {
      const identity = "voice-bot-" + String(index + 1);
      const client = await this.clientFor(index);
      const guild = await client.guilds.fetch(guildId);
      await guild.channels.fetch(channelId);
      const connection = joinVoiceChannel({ channelId, guildId, adapterCreator: guild.voiceAdapterCreator, selfMute: false, selfDeaf: false });
      await entersState(connection, VoiceConnectionStatus.Ready, 10000);
      const player = newPlayer();
      const session: DiscordVoiceSession = { client, connection, player, stream: new PassThrough({ objectMode: true }), played: new EnergyMeter(this.config.voiceProbeHz), userId: String(client.user?.id ?? ""), identity, channelId, humanUserIds: new Set<string>() };
      openPlayback(session);
      connection.subscribe(player);
      this.sessions.set(identity, session);
    }
  }

  leave(humanUserId: string): string | null {
    const session = this.sessionFor(humanUserId);
    if (!session) return null;
    session.humanUserIds.delete(humanUserId);
    if (session.humanUserIds.size > 0) return null;
    session.stream.end();
    session.connection.destroy();
    this.sessions.delete(session.identity);
    return session.identity;
  }

  subscribe(identity: string, userId: string, onFrame: (frame: VoiceFrame) => void): void {
    const session = this.sessions.get(identity);
    if (!session) return;
    const opus = session.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    opus.on("data", (packet: Buffer) => {
      onFrame({
        voiceId: userId,
        direction: "discord-to-zellous",
        opusPayload: packet.toString("base64"),
        ssrc: 0,
        sequence: 0,
        timestamp: Date.now(),
        sampleRate: 48000,
        channels: 2,
        codec: "opus",
        marker: false
      });
    });
  }

  send(identity: string, frame: VoiceFrame): boolean {
    const session = this.sessions.get(identity);
    if (!session) return false;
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

  identities(): string[] {
    return Array.from(this.sessions.keys());
  }

  boundIdentities(): Array<{ identity: string; botUserId: string; channelId: string; humanUserIds: string[] }> {
    return Array.from(this.sessions.values()).map((session) => ({ identity: session.identity, botUserId: session.userId, channelId: session.channelId, humanUserIds: [...session.humanUserIds] }));
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      session.stream.end();
      session.connection.destroy();
    }
    this.sessions.clear();
    for (const client of this.clients.values()) client.destroy();
    this.clients.clear();
  }
}
