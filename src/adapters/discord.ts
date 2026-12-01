import { guestVoiceState, type GuestVoiceStateOut } from "../guests/voice-state.js";
import type { GatewayState } from "../connectivity.js";
import { Client, Events, GatewayIntentBits, type Channel, type Interaction, type MessageReaction, type PartialMessageReaction, type Presence, type Typing, type VoiceState } from "discord.js";
import { createHash } from "node:crypto";
import { createCanonicalEvent } from "../canonical.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { mapDiscordChannelToRoom, mapDiscordMessageToMessage, mapDiscordPresenceToPresence, mapGatewayMessageToDiscordLike, mapMessageToDiscordPayload, roomToDiscordCreate, roomToDiscordPatch, stableDiscordVersion, type DiscordChannelLike, type GatewayMessageLike } from "../mappers.js";
import { discordRequestWithToken } from "../discord-rest.js";
import { discordChannelId, discordMessagePubkey } from "../live/source.js";
import { WebhookSender } from "../live/webhooks.js";
import { hintFromGatewayMessage, ProfileResolver, type DiscordMemberBody, type DiscordProfile, type ProfileHint } from "../live/profile.js";
import type { MappingStore } from "../mapping.js";
import type { BridgeEchoStore } from "../sync/echo.js";
import type { ActorRef, AdapterSnapshot, ApplyResult, BridgeAdapter, CanonicalEvent, MessageRecord, RoomRecord, Source } from "../types.js";

export const BASE_INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildMessageTyping, GatewayIntentBits.GuildVoiceStates];
export const PRIVILEGED_INTENTS = [GatewayIntentBits.MessageContent, GatewayIntentBits.GuildPresences, GatewayIntentBits.GuildMembers];

export function gatewayIntents(config: Config): number[] {
  return config.privilegedIntentsEnabled ? [...BASE_INTENTS, ...PRIVILEGED_INTENTS] : [...BASE_INTENTS];
}

export function degradedFeatures(config: Config, readiness?: { complete: boolean }): string[] {
  const features: string[] = [];
  if (!config.privilegedIntentsEnabled) features.push("message-content", "presence", "member-list");
  const complete = readiness ? readiness.complete : false;
  if (!complete) features.push("per-user-voice-reflection");
  return features;
}

function messageChannelId(message: MessageRecord | undefined, mapping: MappingStore | undefined, room: { discordId?: string | null } | null | undefined): string {
  const roomId = String(message?.roomId ?? "");
  const zellousId = roomId.startsWith("room-") ? roomId : null;
  const mapped = zellousId ? mapping?.getRoomByZellousId(zellousId) : undefined;
  return discordChannelId(roomId, room, mapped);
}

function bridgeActor() {
  return { source: "discord" as Source, sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null };
}

export async function discordRequest(config: Config, method: string, path: string, body?: unknown): Promise<unknown> {
  return await discordRequestWithToken(config.discordToken.reveal(), method, path, body);
}

export type GuestVoiceState = GuestVoiceStateOut;

export interface VoiceSeen {
  userId: string;
  channelId: string | null;
  channelName: string | null;
  channelType: number | null;
  selfMute: boolean;
  selfDeaf: boolean;
  serverMute: boolean;
  serverDeaf: boolean;
  bot: boolean | null;
  memberKnown: boolean;
  hint: ProfileHint;
}

export class DiscordAdapter implements BridgeAdapter {
  readonly source: Source = "discord";
  private client: Client | null = null;
  readonly profiles: ProfileResolver;
  private gatewayDisconnects = 0;
  private gatewayReconnecting = 0;
  private gatewayResumes = 0;
  private lastReadyAt: number | null = null;
  private handler: ((event: CanonicalEvent) => Promise<void>) | null = null;
  interactionHandler: ((interaction: Interaction) => Promise<void>) | null = null;
  voiceStateHandler: ((state: GuestVoiceState) => void) | null = null;
  readonly webhooks: WebhookSender | null;
  private recoveringSince: number | null = null;
  private rebuilding = false;
  private rebuilds = 0;
  private rebuildBackoffMs = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private readonly recoveryGraceMs = Number(process.env.GATEWAY_RECOVERY_GRACE_MS ?? 30000);

  gatewayState(): GatewayState {
    const client = this.client;
    const ready = client !== null && client.isReady() && this.recoveringSince === null;
    return { ready, status: client ? Number(client.ws.status) : -1, pingMs: client ? Math.round(client.ws.ping) : -1, disconnects: this.gatewayDisconnects, reconnecting: this.gatewayReconnecting, resumes: this.gatewayResumes, recovering: this.recoveringSince !== null, rebuilds: this.rebuilds, lastReadyAt: this.lastReadyAt === null ? null : new Date(this.lastReadyAt).toISOString() };
  }

  get gatewayClient(): Client | null {
    return this.client;
  }

  constructor(private readonly config: Config, private readonly logger: Logger, private readonly mapping: MappingStore, private readonly echo: BridgeEchoStore) {
    this.webhooks = config.discordWebhooks ? new WebhookSender((method, path, body) => discordRequest(config, method, path, body), logger) : null;
    this.profiles = new ProfileResolver(config, async (userId) => {
      try { return await discordRequest(config, "GET", "/guilds/" + config.discordGuildId + "/members/" + userId) as DiscordMemberBody; } catch { return null; }
    });
  }

  async snapshot(): Promise<AdapterSnapshot> {
    const channels = await discordRequest(this.config, "GET", "/guilds/" + this.config.discordGuildId + "/channels") as DiscordChannelLike[];
    const rooms = channels.map((channel) => mapDiscordChannelToRoom(channel, this.config.zellousServerId, this.config.discordGuildId));
    return { source: this.source, version: Date.now(), rooms, messages: [], presence: [], profiles: [], voice: [], voiceWorkers: [] };
  }

  async apply(event: CanonicalEvent): Promise<ApplyResult> {
    const room = event.payload.room as RoomRecord | undefined;
    const roomRef = room ?? (event.room as { discordId?: string | null } | null);
    const message = event.payload.message as MessageRecord | undefined;
    if (event.operation === "room.create" || event.operation === "room.upsert") {
      if (room && process.env.ZDBRIDGE_READ_ONLY !== "1") {
        const existing = (await discordRequest(this.config, "GET", "/guilds/" + this.config.discordGuildId + "/channels") as DiscordChannelLike[]).find(function(channel) { return channel.name === room.name; });
        if (existing) await discordRequest(this.config, "PATCH", "/channels/" + existing.id, roomToDiscordPatch(room));
        else await discordRequest(this.config, "POST", "/guilds/" + this.config.discordGuildId + "/channels", roomToDiscordCreate(room));
      }
    } else if (event.operation.startsWith("room.")) {
      if (room && room.discordId) await discordRequest(this.config, "PATCH", "/channels/" + room.discordId, roomToDiscordPatch(room));
      if (event.operation === "room.delete" || event.operation === "room.tombstone") {
        if (room && room.discordId) await discordRequest(this.config, "DELETE", "/channels/" + room.discordId);
      }
    } else if (event.operation === "message.create" || event.operation === "message.correction" || event.operation === "message.attachment") {
      if (message && this.webhooks && event.operation === "message.create" && message.author.source === "zellous" && !message.replyTo) {
        const webhookId = await this.webhooks.post(messageChannelId(message, this.mapping, roomRef), { username: message.author.displayName, avatarUrl: message.author.avatarUrl ?? "", content: message.content });
        if (webhookId !== null) {
          if (webhookId) this.echo.rememberDiscord(webhookId);
          return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: false };
        }
      }
      if (message) {
        const nonce = "zdb-" + createHash("sha256").update(message.zellousEventId ?? event.sourceId).digest("hex").slice(0, 16);
        this.echo.rememberNonce(nonce);
        const created = await discordRequest(this.config, "POST", "/channels/" + messageChannelId(message, this.mapping, roomRef) + "/messages", { ...mapMessageToDiscordPayload(message), nonce }) as { id?: string } | null;
        if (created?.id) this.echo.rememberDiscord(String(created.id));
      }
    } else if (event.operation === "message.reaction") {
      const reactions = message?.reactions ?? [];
      for (const reaction of reactions) await discordRequest(this.config, "PUT", "/channels/" + messageChannelId(message, this.mapping, roomRef) + "/messages/" + reaction.messageId + "/reactions/" + encodeURIComponent(reaction.emoji) + "/@me");
    } else if (event.operation === "message.delete") {
      if (message?.discordId) await discordRequest(this.config, "DELETE", "/channels/" + messageChannelId(message, this.mapping, roomRef) + "/messages/" + message.discordId);
    } else if (event.operation === "message.typing") {
      if (message) await discordRequest(this.config, "POST", "/channels/" + messageChannelId(message, this.mapping, roomRef) + "/typing");
    }
    return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: false };
  }

  async subscribe(handler: (event: CanonicalEvent) => Promise<void>): Promise<() => Promise<void>> {
    this.handler = handler;
    await this.startClient();
    this.watchdog = setInterval(() => { void this.watch(); }, 2000);
    this.watchdog.unref();
    return async () => {
      if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
      this.handler = null;
      await this.client?.destroy();
      this.client = null;
    };
  }

  private async startClient(): Promise<void> {
    const handler = this.handler;
    if (!handler) return;
    const client = new Client({ intents: gatewayIntents(this.config) });
    this.client = client;
    let ready = false;
    const publish = async (event: CanonicalEvent) => {
      if (!ready) return;
      try { await handler(event); } catch (error) { this.logger.error("discord event degraded", { operation: event.operation, message: error instanceof Error ? error.message : String(error) }); }
    };
    client.on(Events.ClientReady, () => { ready = true; this.lastReadyAt = Date.now(); this.recoveringSince = null; });
    client.on(Events.ShardDisconnect, () => { this.gatewayDisconnects += 1; this.recoveringSince ??= Date.now(); });
    client.on(Events.ShardReconnecting, () => { this.gatewayReconnecting += 1; this.recoveringSince ??= Date.now(); });
    client.on(Events.ShardResume, () => { this.gatewayResumes += 1; this.recoveringSince = null; });
    client.on(Events.ChannelCreate, async (channel: Channel) => { await publish(this.channelEvent(channel, "room.create")); });
    client.on(Events.ChannelUpdate, async (channel: Channel) => { await publish(this.channelEvent(channel, "room.rename")); });
    client.on(Events.ChannelDelete, async (channel: Channel) => { await publish(this.channelEvent(channel, "room.delete")); });
    client.on(Events.MessageCreate, async (message: GatewayMessageLike) => { await this.publishGatewayMessage(message, "message.create", publish); });
    client.on(Events.MessageUpdate, async (message: GatewayMessageLike) => { await this.publishGatewayMessage(message, "message.correction", publish); });
    client.on(Events.GuildMemberUpdate, async (_old, member) => {
      const userId = String(member?.id ?? "");
      if (!userId || String(member?.guild?.id ?? this.config.discordGuildId) !== this.config.discordGuildId || !this.profiles.known(userId)) return;
      const profile = this.profiles.remember(userId, { username: member.user?.username, globalName: member.user?.globalName, userAvatar: member.user?.avatar, memberKnown: true, nick: member.nickname, guildAvatar: member.avatar });
      await publish(this.profileEvent(userId, profile));
    });
    client.on(Events.MessageDelete, async (message: GatewayMessageLike) => { await publish(this.messageEvent(message, "message.delete")); });
    client.on(Events.MessageReactionAdd, async (reaction: MessageReaction | PartialMessageReaction) => { await publish(this.reactionEvent(reaction, "message.reaction")); });
    client.on(Events.TypingStart, async (typing: Typing) => { await publish(this.typingEvent(typing)); });
    client.on(Events.PresenceUpdate, async (oldPresence: Presence | null, newPresence: Presence) => {
      const presence = newPresence ?? oldPresence;
      if (!presence) return;
      await publish(this.presenceEvent(presence));
    });
    client.on(Events.VoiceStateUpdate, async (oldState: VoiceState, newState: VoiceState) => { const state = newState ?? oldState; if (!state) return; this.voiceStateUpdates += 1; this.lastVoiceStateUpdateAt = Date.now(); this.emitGuestState(newState ?? null, oldState ?? null); if (oldState?.channelId === newState?.channelId) return; await publish(this.voiceEvent(state)); });
    client.on(Events.InteractionCreate, (interaction: Interaction) => {
      const handle = this.interactionHandler;
      if (!handle) return;
      handle(interaction).catch((error: unknown) => this.logger.warn("discord interaction degraded", { message: error instanceof Error ? error.message : String(error) }));
    });
    client.on(Events.Error, async (error: Error) => { this.logger.error("discord gateway error", { message: error.message }); });
    await client.login(this.config.discordToken.reveal());
    for (let attempt = 0; attempt < 40 && !(client.isReady() && client.guilds.cache.get(this.config.discordGuildId)); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 500));
    if (client.isReady()) { ready = true; this.recoveringSince = null; }
    const guild = client.guilds.cache.get(this.config.discordGuildId);
    for (const state of guild?.voiceStates.cache.values() ?? []) if (state.channelId && !state.member?.user?.bot) { this.emitGuestState(state, null); await publish(this.voiceEvent(state)); }
  }

  private async watch(): Promise<void> {
    if (this.rebuilding || this.recoveringSince === null || !this.handler) return;
    if (Date.now() - this.recoveringSince < Math.max(this.recoveryGraceMs, this.rebuildBackoffMs)) return;
    this.rebuilding = true;
    try {
      this.logger.warn("discord gateway did not recover, rebuilding the client", { recoveringMs: Date.now() - this.recoveringSince, rebuilds: this.rebuilds });
      const old = this.client;
      this.client = null;
      try { await old?.destroy(); } catch (error) { this.logger.warn("discord client destroy failed", { message: error instanceof Error ? error.message : String(error) }); }
      this.rebuilds += 1;
      await this.startClient();
      this.rebuildBackoffMs = 0;
      this.logger.info("discord gateway client rebuilt", { rebuilds: this.rebuilds });
    } catch (error) {
      this.rebuildBackoffMs = Math.min(60000, Math.max(5000, this.rebuildBackoffMs * 2));
      this.recoveringSince = Date.now();
      this.logger.error("discord gateway rebuild failed", { message: error instanceof Error ? error.message : String(error), nextAttemptMs: this.rebuildBackoffMs });
    } finally {
      this.rebuilding = false;
    }
  }

  async close(): Promise<void> {
    if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
    this.handler = null;
    this.client?.destroy();
    this.client = null;
  }

  private channelEvent(channel: Channel, operation: "room.create" | "room.rename" | "room.delete"): CanonicalEvent {
    const room = mapDiscordChannelToRoom(channel as unknown as DiscordChannelLike, this.config.zellousServerId, this.config.discordGuildId);
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: channel.id,
      operation,
      version: Date.now(),
      occurredAt: Date.now(),
      actor: bridgeActor(),
      room: { roomId: room.roomId, discordId: room.discordId, zellousId: room.zellousId, serverId: room.serverId, guildId: room.guildId, type: room.type, parentId: room.parentId, position: room.position, name: room.name, topic: room.topic },
      payload: { room },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private isBridgeEcho(message: GatewayMessageLike): boolean {
    const id = String(message.id ?? "");
    const nonce = String(message.nonce ?? "");
    return this.echo.isDiscord(id) || this.echo.isNonce(nonce) || nonce.startsWith("zdb-") || (this.webhooks?.ownsWebhook(message.webhookId ?? null) ?? false);
  }

  private async fetchMessageContent(channelId: string, messageId: string): Promise<string> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const fetched = await discordRequest(this.config, "GET", "/channels/" + channelId + "/messages/" + messageId) as { content?: string } | null;
      const content = String(fetched?.content ?? "");
      if (content) return content;
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return "";
  }

  private async publishGatewayMessage(message: GatewayMessageLike, operation: "message.create" | "message.correction", publish: (event: CanonicalEvent) => Promise<void>): Promise<void> {
    const id = String(message.id ?? "");
    if (!id || this.isBridgeEcho(message) || this.echo.isDiscordSeen(id)) return;
    const channelId = String(message.channelId ?? message.channel?.id ?? "");
    const content = String(message.content ?? "") || await this.fetchMessageContent(channelId, id);
    if (!content) return;
    this.echo.rememberDiscordSeen(id);
    const authorId = String(message.author?.id ?? "");
    const profile = authorId ? await this.profiles.resolve(authorId, hintFromGatewayMessage(message)) : undefined;
    await publish(this.messageEvent({ ...message, id, channelId, content }, operation, profile));
  }

  private profileEvent(userId: string, profile: DiscordProfile): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: userId,
      operation: "profile.update",
      version: Date.now(),
      occurredAt: Date.now(),
      actor: bridgeActor(),
      room: null,
      payload: { profile: { discordUserId: userId, name: profile.name, avatarUrl: profile.avatarUrl } },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private messageEvent(message: GatewayMessageLike, operation: "message.create" | "message.correction" | "message.delete", profile?: DiscordProfile): CanonicalEvent {
    const channelId = String(message.channelId ?? message.channel?.id ?? "");
    const room = mapDiscordChannelToRoom({ id: channelId, type: 0, name: "channel" }, this.config.zellousServerId, this.config.discordGuildId);
    const gateway = mapGatewayMessageToDiscordLike(message);
    const actor: ActorRef = { source: this.source, sourceUserId: gateway.author.id, bridgePubkey: discordMessagePubkey(this.config, gateway.author.id), displayName: profile?.name ?? gateway.author.username, avatarUrl: profile?.avatarUrl ?? null };
    const mapped = mapDiscordMessageToMessage(gateway, room, actor);
    const nativeId = String(message.id);
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: nativeId,
      operation,
      version: stableDiscordVersion(nativeId),
      occurredAt: mapped.createdAt,
      actor,
      room: null,
      payload: { message: mapped },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private reactionEvent(reaction: MessageReaction | PartialMessageReaction, operation: "message.reaction"): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: String(reaction.message?.id ?? ""),
      operation,
      version: Date.now(),
      occurredAt: Date.now(),
      actor: bridgeActor(),
      room: null,
      payload: { reaction: { emoji: String(reaction.emoji?.name ?? reaction.emoji?.id ?? ""), userId: String(reaction.users.cache.last()?.id ?? "") } },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private typingEvent(typing: Typing): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: String(typing.channel?.id ?? ""),
      operation: "message.typing",
      version: Date.now(),
      occurredAt: Date.now(),
      actor: bridgeActor(),
      room: null,
      payload: { typing: { userId: String(typing.user?.id ?? ""), channelId: String(typing.channel?.id ?? "") } },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private presenceEvent(presence: Presence): CanonicalEvent {
    const mapped = mapDiscordPresenceToPresence(String(presence.userId ?? presence.user?.id ?? ""), String(presence.status ?? "online"), null, false, false);
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: mapped.userId,
      operation: "presence.update",
      version: Date.now(),
      occurredAt: Date.now(),
      actor: bridgeActor(),
      room: null,
      payload: { presence: mapped },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  voiceStateUpdates = 0;
  lastVoiceStateUpdateAt = 0;
  memberFetches = 0;

  private emitGuestState(next: VoiceState | null, previous: VoiceState | null): void {
    const handler = this.voiceStateHandler;
    if (!handler) return;
    const candidate = next ?? previous;
    if (next && next.channelId && candidate && !candidate.member && candidate.id) {
      this.memberFetches += 1;
      void next.guild.members.fetch(candidate.id).then((member) => {
        const state = guestVoiceState({ id: next.id, channelId: next.channelId, selfMute: next.selfMute, selfDeaf: next.selfDeaf, serverMute: next.serverMute, serverDeaf: next.serverDeaf, member } as never, null);
        if (state) handler(state);
      }).catch((error: unknown) => {
        this.logger.warn("guest member fetch failed, showing the user without a profile", { message: error instanceof Error ? error.message : String(error) });
        const state = guestVoiceState(next as never, previous as never);
        if (state) handler(state);
      });
      return;
    }
    const state = guestVoiceState(next as never, previous as never);
    if (!state) return;
    try { handler(state); } catch (error) { this.logger.warn("guest voice state handler failed", { message: error instanceof Error ? error.message : String(error) }); }
  }

  voiceStateSnapshot(): VoiceSeen[] {
    const guild = this.client?.guilds.cache.get(this.config.discordGuildId);
    const out: VoiceSeen[] = [];
    for (const state of guild?.voiceStates.cache.values() ?? []) {
      const member = state.member;
      out.push({ userId: state.id, channelId: state.channelId, channelName: state.channel?.name ?? null, channelType: state.channel?.type ?? null, selfMute: Boolean(state.selfMute), selfDeaf: Boolean(state.selfDeaf), serverMute: Boolean(state.serverMute), serverDeaf: Boolean(state.serverDeaf), bot: member ? Boolean(member.user?.bot) : null, memberKnown: Boolean(member), hint: { username: member?.user?.username ?? null, globalName: member?.user?.globalName ?? null, userAvatar: member?.user?.avatar ?? null, memberKnown: Boolean(member), nick: member?.nickname ?? null, guildAvatar: member?.avatar ?? null } });
    }
    return out;
  }

  voiceChannelList(): Array<{ id: string; name: string; type: number }> {
    const guild = this.client?.guilds.cache.get(this.config.discordGuildId);
    return [...(guild?.channels.cache.values() ?? [])].filter((channel) => channel.isVoiceBased()).map((channel) => ({ id: channel.id, name: channel.name, type: Number(channel.type) }));
  }

  private voiceEvent(state: VoiceState): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: String(state.id ?? state.member?.user?.id ?? ""),
      operation: state.channelId ? "voice.join" : "voice.leave",
      version: Date.now(),
      occurredAt: Date.now(),
      actor: bridgeActor(),
      room: null,
      payload: { voice: { userId: String(state.id ?? state.member?.user?.id ?? ""), guildId: String(state.guild?.id ?? ""), bot: Boolean(state.member?.user?.bot), channelId: state.channelId ?? null, muted: Boolean(state.mute), deafened: Boolean(state.deaf), speaking: false } },
      suppressionKey: null,
      tracing: [this.source]
    });
  }
}