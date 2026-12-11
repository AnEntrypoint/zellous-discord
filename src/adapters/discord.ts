import { identityLinks } from "../live/identity-links.js";
import { trafficMeter } from "../traffic.js";
import { guestVoiceState, type GuestVoiceStateOut } from "../guests/voice-state.js";
import { forgetGuildChannels, guildChannels } from "../discord-channels.js";
import { bridgeSecretKey, publicKeyHex } from "../identity.js";
import type { GatewayState } from "../connectivity.js";
import { ActivityType, Client, Events, GatewayIntentBits, Partials, type PartialUser, type User, type AnyThreadChannel, type Channel, type Interaction, type MessageReaction, type PartialMessageReaction, type Presence, type Typing, type VoiceState } from "discord.js";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createCanonicalEvent } from "../canonical.js";
import { watchRemovals, type RemovalSource } from "../live/removals.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { mapDiscordChannelToRoom, mapDiscordMessageToMessage, mapDiscordPresenceToPresence, customStatusHolders, customStatusText, type CustomHolder, mapGatewayMessageToDiscordLike, roomToDiscordCreate, roomToDiscordPatch, stableDiscordVersion, type DiscordChannelLike, type GatewayMessageLike } from "../mappers.js";
import { discordRequestWithToken } from "../discord-rest.js";
import { discordChannelId, discordMessagePubkey, visibleDiscordContent } from "../live/source.js";
import { WebhookSender } from "../live/webhooks.js";
import { DIRECT_HINT, DirectHints, isDirect } from "../live/direct.js";
import { isPublicThread, isThreadChannel, mirrorScope, threadContent, type ThreadScope, type ThreadShape } from "../live/threads.js";
import { failureText, NoticeLimit } from "../live/failure.js";
import { GAP_FETCH, replayGap, type GapPorts, type GapReaction } from "../live/gap-replay.js";
import { DeletionBacklog } from "../live/gap-backlog.js";
import { CATCHUP_MAX_MS, CATCHUP_OVERLAP_MS, DowntimeCatchUp } from "../live/catchup.js";
import type { DiscordTypist } from "../live/typing.js";
import { hintFromGatewayMessage, profileFromParts, ProfileResolver, type DiscordMemberBody, type DiscordProfile, type ProfileHint } from "../live/profile.js";
import type { MappingStore } from "../mapping.js";
import type { BridgeEchoStore } from "../sync/echo.js";
import type { ActorRef, AdapterSnapshot, ApplyResult, BridgeAdapter, CanonicalEvent, DiscordReaction, MentionRef, MessageRecord, ReplyContext, RoomRecord, Source, ZellousReaction } from "../types.js";
import { MessageLinks, type MessageLink } from "../live/links.js";
import { MemberDirectory, MENTION_LIMIT, resolveMentions } from "../live/mentions.js";
import { isEmptyParts, messageParts, type MessageBody } from "../live/discord-parts.js";
import { chunkText, composeText, DISCORD_CONTENT_LIMIT, excerpt, reactionForDiscord, renderTokens, quietPin, replyPrefix, withAttachmentUrls, type RichAttachment } from "../live/render.js";
import { CHAT_CHANNEL_TYPES } from "../live/side-chats.js";

export function quoteOfCopy(author: string, content: string, origin: string): { name: string; text: string } {
  const lines = content.split("\n");
  while (lines.length > 1 && lines[0].startsWith("-# ")) lines.shift();
  let text = lines.join("\n");
  let name = author;
  const prefixed = origin === "zellous" ? /^\*{0,2}\[([^\]\n]{1,80})\]\*{0,2} /.exec(text) : null;
  if (prefixed) {
    name = prefixed[1];
    text = text.slice(prefixed[0].length);
  }
  return { name, text };
}

export const BASE_INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildMessageTyping, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.DirectMessages, GatewayIntentBits.GuildModeration];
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

const BRIDGED_MESSAGE_TYPES = new Set([0, 6, 19, 20, 23]);
const PIN_MESSAGE_TYPE = 6;
const FAILURE_MARK = "⚠️";
const NOTICE_AUTHOR = "discord-notices";

export function ignoreMissing(error: unknown): void {
  if (!/status 404\b/.test(error instanceof Error ? error.message : String(error))) throw error;
}
const UNKNOWN_MESSAGE = 10008;

interface GapGatewayMessage {
  id: string;
  editedTimestamp?: number | null;
  reactions: { cache: Map<string, { emoji: { id: string | null; name: string | null }; users: { fetch(options: { limit: number }): Promise<Map<string, { id: string }>> } }> };
}

interface GapMessages {
  fetch(options: { limit: number }): Promise<Map<string, GapGatewayMessage>>;
  fetch(options: { message: string; force: boolean }): Promise<unknown>;
}
export const BOT_PRESENCE = { status: "online" as const, activities: [{ name: "Zellous, /sb help", type: ActivityType.Watching }] };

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
  readonly members: MemberDirectory;
  private readonly ownReactions = new Set<string>();
  private gatewayDisconnects = 0;
  private gatewayReconnecting = 0;
  private gatewayResumes = 0;
  private lastReadyAt: number | null = null;
  private handler: ((event: CanonicalEvent) => Promise<void>) | null = null;
  interactionHandler: ((interaction: Interaction) => Promise<void>) | null = null;
  linkedEvents: { banEvent(userId: string, banned: boolean): void; memberEvent(userId: string, timeoutUntil: number | null): void } | null = null;
  voiceStateHandler: ((state: GuestVoiceState) => void) | null = null;
  accessChanged: (() => void) | null = null;
  private typingListener: ((typist: DiscordTypist) => void) | null = null;
  private catchUp: DowntimeCatchUp | null = null;
  private readonly directHints = new DirectHints();
  private replayed = 0;
  private readonly missedDeletes = new DeletionBacklog();
  private readonly failureLimit = new NoticeLimit();
  private readonly failed = new Map<string, { channelId: string; noticeId: string }>();
  private aliveTimer: NodeJS.Timeout | null = null;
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

  constructor(private readonly config: Config, private readonly logger: Logger, private readonly mapping: MappingStore, private readonly echo: BridgeEchoStore, private readonly links: MessageLinks = new MessageLinks(null)) {
    this.catchUp = process.env.ZDBRIDGE_PROBE === "1" || process.env.ZDBRIDGE_MOCK === "1" ? null : new DowntimeCatchUp(join(config.bridgeStateDir, "discord-alive.json"));
    this.webhooks = config.discordWebhooks ? new WebhookSender((method, path, body) => discordRequest(config, method, path, body), logger) : null;
    this.members = new MemberDirectory(config.discordGuildId, async (after) => await discordRequest(config, "GET", "/guilds/" + config.discordGuildId + "/members?limit=1000&after=" + after) as DiscordMemberBody[], (userId) => discordMessagePubkey(config, userId), (message) => logger.warn("discord member list unavailable, Zellous @names stay plain text", { message }));
    this.profiles = new ProfileResolver(config, async (userId) => {
      try { return await discordRequest(config, "GET", "/guilds/" + config.discordGuildId + "/members/" + userId) as DiscordMemberBody; } catch { return null; }
    });
  }

  async snapshot(): Promise<AdapterSnapshot> {
    const channels = await guildChannels<DiscordChannelLike>(this.config.discordToken.reveal(), this.config.discordGuildId);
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
        forgetGuildChannels();
      }
    } else if (event.operation.startsWith("room.")) {
      if (room && room.discordId) await discordRequest(this.config, "PATCH", "/channels/" + room.discordId, roomToDiscordPatch(room));
      if (event.operation === "room.delete" || event.operation === "room.tombstone") {
        if (room && room.discordId) await discordRequest(this.config, "DELETE", "/channels/" + room.discordId);
      }
    } else if (event.operation === "message.create" || event.operation === "message.correction" || event.operation === "message.attachment") {
      if (message) await this.deliver(message, roomRef, event.sourceId);
    } else if (event.operation === "message.reaction") {
      const reaction = event.payload.reaction as ZellousReaction | undefined;
      if (reaction) await this.deliverReaction(reaction);
    } else if (event.operation === "message.delete") {
      if (message?.zellousEventId) await this.deliverDeletion(message.zellousEventId);
    }
    return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: false };
  }

  private async deliver(message: MessageRecord, roomRef: RoomRecord | { discordId?: string | null } | null | undefined, sourceId: string): Promise<void> {
    const zellousId = String(message.zellousEventId ?? sourceId);
    if (this.links.byZellous(zellousId)) return;
    const channelId = messageChannelId(message, this.mapping, roomRef);
    const body = withAttachmentUrls(message.content, message.attachments);
    const mentionTags = message.mentionTags ?? [];
    const wanted = mentionTags.length > 0 || /@|nostr:npub1/.test(body);
    const mentions = wanted ? resolveMentions(body, { tags: mentionTags, reply: Boolean(message.replyTo), author: message.author.sourceUserId, bridgePubkeys: [publicKeyHex(bridgeSecretKey(this.config))] }, await this.members.list(), identityLinks(this.config.bridgeStateDir).mentions) : { content: body, users: [] as string[] };
    let text = mentions.content;
    const parent = message.replyTo ? this.links.byZellous(message.replyTo) : null;
    const threadId = parent?.threadId && await this.openThread(parent.threadId) ? parent.threadId : undefined;
    const place = threadId ?? channelId;
    if (message.replyTo) {
      const jump = parent ? " <https://discord.com/channels/" + this.config.discordGuildId + "/" + (parent.threadId ?? parent.channelId) + "/" + parent.discordIds[0] + ">" : "";
      const quoted = parent ? await this.parentQuote(parent) : null;
      text = "-# " + replyPrefix(quoted?.name || "an earlier message", quoted?.text ?? "") + jump + "\n" + text;
    }
    const name = message.author.displayName || message.author.sourceUserId;
    const original = message.editOf ? this.links.byRoot(message.editOf) : null;
    if (original && original.origin === "zellous" && original.authorPubkey === message.author.sourceUserId) {
      await this.deliverEdit(original, zellousId, message, text, mentions.users, name);
      return;
    }
    const posted: string[] = [];
    const remember = (id: string) => {
      if (!id) return;
      posted.push(id);
      this.echo.rememberDiscord(id);
      this.links.add({ zellousId, discordIds: [...posted], channelId, origin: "zellous", authorPubkey: message.author.sourceUserId, discordUserId: null, name, text: message.content, createdAt: message.createdAt, ...(threadId ? { threadId } : {}), ...(message.zellousThread ? { zellousThread: message.zellousThread } : {}), ...(message.editOf ? { rootId: message.editOf } : {}) });
    };
    if (this.webhooks && message.author.source === "zellous") {
      let delivered = 0;
      for (const chunk of chunkText(text)) {
        const id = await this.webhooks.post(channelId, { username: name, avatarUrl: message.author.avatarUrl ?? "", content: chunk, mentionUsers: mentions.users, ...(threadId ? { threadId } : {}) });
        if (id === null) break;
        delivered += 1;
        remember(id);
      }
      if (delivered > 0) {
        if (delivered < chunkText(text).length) throw new Error("only part of a long message was delivered");
        return;
      }
    }
    const room = DISCORD_CONTENT_LIMIT - visibleDiscordContent(name, "").length;
    for (const [index, chunk] of chunkText(text, room).entries()) {
      const nonce = "zdb-" + createHash("sha256").update(zellousId + ":" + String(index)).digest("hex").slice(0, 16);
      this.echo.rememberNonce(nonce);
      const body: Record<string, unknown> = { content: visibleDiscordContent(name, chunk), allowed_mentions: { parse: [], users: mentions.users }, nonce };
      if (index === 0 && parent && (parent.threadId ?? parent.channelId) === place) body.message_reference = { message_id: parent.discordIds[0], fail_if_not_exists: false };
      const created = await discordRequest(this.config, "POST", "/channels/" + place + "/messages", body) as { id?: string } | null;
      remember(String(created?.id ?? ""));
    }
  }

  private async parentQuote(link: MessageLink): Promise<{ name: string; text: string } | null> {
    if (link.name && link.text) return { name: link.name, text: link.text };
    const messageId = link.discordIds[0];
    if (!messageId) return null;
    try {
      const body = await discordRequest(this.config, "GET", "/channels/" + (link.threadId ?? link.channelId) + "/messages/" + messageId) as MessageBody & { author?: { username?: string; global_name?: string | null } };
      return quoteOfCopy(String(body.author?.global_name || body.author?.username || ""), composeText(messageParts(body)).content, link.origin);
    } catch (error) {
      this.logger.warn("reply parent not read from discord", { message: error instanceof Error ? error.message.slice(0, 160) : "unknown" });
      return null;
    }
  }

  private async deliverEdit(original: MessageLink, zellousId: string, message: MessageRecord, text: string, users: string[], name: string): Promise<void> {
    if (message.createdAt < (original.editedAt ?? 0)) return;
    const { channelId, threadId } = original;
    const place = threadId ?? channelId;
    const room = DISCORD_CONTENT_LIMIT - visibleDiscordContent(name, "").length;
    const chunks = chunkText(text, this.webhooks ? DISCORD_CONTENT_LIMIT : room);
    const ids: string[] = [];
    for (const [index, chunk] of chunks.entries()) {
      const existing = original.discordIds[index];
      if (existing) {
        if (!(this.webhooks && await this.webhooks.edit(channelId, existing, chunk, users, threadId))) await discordRequest(this.config, "PATCH", "/channels/" + place + "/messages/" + existing, { content: visibleDiscordContent(name, chunk), allowed_mentions: { parse: [], users } });
        ids.push(existing);
        continue;
      }
      let id = this.webhooks ? await this.webhooks.post(channelId, { username: name, avatarUrl: message.author.avatarUrl ?? "", content: chunk, mentionUsers: users, ...(threadId ? { threadId } : {}) }) : null;
      if (id === null) id = String((await discordRequest(this.config, "POST", "/channels/" + place + "/messages", { content: visibleDiscordContent(name, chunk), allowed_mentions: { parse: [], users } }) as { id?: string } | null)?.id ?? "");
      if (id) { this.echo.rememberDiscord(id); ids.push(id); }
    }
    this.links.replace(original.zellousId, { ...original, zellousId, rootId: original.rootId ?? original.zellousId, discordIds: ids, name, text: message.content, editedAt: message.createdAt });
    for (const id of original.discordIds.slice(chunks.length)) {
      if (this.webhooks && await this.webhooks.remove(channelId, id, threadId)) continue;
      await discordRequest(this.config, "DELETE", "/channels/" + place + "/messages/" + id);
    }
  }

  async setVoiceStatus(channelId: string, status: string): Promise<void> {
    await discordRequest(this.config, "PUT", "/channels/" + channelId + "/voice-status", { status });
  }

  async postNotice(channelId: string, content: string): Promise<string> {
    const nonce = "zdb-note-" + randomBytes(6).toString("hex");
    this.echo.rememberNonce(nonce);
    const created = await discordRequest(this.config, "POST", "/channels/" + channelId + "/messages", { content, nonce, allowed_mentions: { parse: [] } }) as { id?: string } | null;
    const id = String(created?.id ?? "");
    if (id) this.echo.rememberDiscord(id);
    return id;
  }

  async editNotice(channelId: string, messageId: string, content: string): Promise<void> {
    this.echo.rememberDiscord(messageId);
    await discordRequest(this.config, "PATCH", "/channels/" + channelId + "/messages/" + messageId, { content, allowed_mentions: { parse: [] } });
  }

  async textChannelIds(): Promise<string[]> {
    const channels = await guildChannels<{ id: string; type: number }>(this.config.discordToken.reveal(), this.config.discordGuildId);
    return channels.filter((channel) => channel.type === 0 || channel.type === 5).map((channel) => channel.id);
  }

  async chatChannelIds(): Promise<string[]> {
    const channels = await guildChannels<{ id: string; type: number }>(this.config.discordToken.reveal(), this.config.discordGuildId);
    return channels.filter((channel) => CHAT_CHANNEL_TYPES.has(channel.type)).map((channel) => channel.id);
  }

  async findOwnPin(channelId: string, heading: string): Promise<string | null> {
    const pins = await discordRequest(this.config, "GET", "/channels/" + channelId + "/pins") as Array<{ id: string; content?: string; author?: { id?: string } }>;
    return pins.find((pin) => pin.author?.id === this.client?.user?.id && String(pin.content ?? "").startsWith(heading))?.id ?? null;
  }

  async pinOwn(channelId: string, messageId: string): Promise<void> {
    await discordRequest(this.config, "PUT", "/channels/" + channelId + "/pins/" + messageId);
  }

  private async deliverDeletion(zellousId: string): Promise<void> {
    const link = this.links.byZellous(zellousId);
    if (!link || link.origin !== "zellous") return;
    this.links.remove(zellousId);
    for (const id of link.discordIds) {
      if (this.webhooks && await this.webhooks.remove(link.channelId, id, link.threadId)) continue;
      await discordRequest(this.config, "DELETE", "/channels/" + (link.threadId ?? link.channelId) + "/messages/" + id).catch(ignoreMissing);
    }
  }

  private reactionPath(channelId: string, messageId: string, emoji: string): string {
    return "/channels/" + channelId + "/messages/" + messageId + "/reactions/" + encodeURIComponent(emoji) + "/@me";
  }

  private async deliverReaction(reaction: ZellousReaction): Promise<void> {
    if (reaction.removed) {
      const stored = this.links.reaction(reaction.eventId);
      if (!stored) return;
      this.links.removeReaction(reaction.eventId);
      if (this.links.findReactions((item) => item.origin === "zellous" && item.discordId === stored.discordId && item.emoji === stored.emoji).length > 0) return;
      await discordRequest(this.config, "DELETE", this.reactionPath(this.placeOf(stored.discordId, stored.channelId), stored.discordId, stored.emoji)).catch(ignoreMissing);
      return;
    }
    const emoji = reactionForDiscord(reaction.content, reaction.tags, (name) => this.client?.guilds.cache.get(this.config.discordGuildId)?.emojis.cache.find((item) => item.name === name)?.id ?? null);
    if (!emoji) return;
    this.ownReactions.add(reaction.discordId + "|" + emoji);
    try { await discordRequest(this.config, "PUT", this.reactionPath(this.placeOf(reaction.discordId, reaction.channelId), reaction.discordId, emoji)); }
    catch (error) { ignoreMissing(error); return; }
    this.links.addReaction({ eventId: reaction.eventId, zellousId: reaction.zellousId, discordId: reaction.discordId, channelId: reaction.channelId, emoji, origin: "zellous", pubkey: reaction.pubkey, discordUserId: null });
  }

  async reportFailure(event: CanonicalEvent): Promise<void> {
    const message = event.payload.message as MessageRecord | undefined;
    if (!message?.discordId) return;
    const channelId = message.threadId ?? String(message.roomId).replace("room-", "");
    const deleted = event.operation === "message.delete";
    if (!deleted) {
      this.ownReactions.add(message.discordId + "|" + FAILURE_MARK);
      await discordRequest(this.config, "PUT", this.reactionPath(channelId, message.discordId, FAILURE_MARK));
    }
    if (!this.failureLimit.claim(channelId)) return;
    const nonce = "zdb-note-" + randomBytes(6).toString("hex");
    this.echo.rememberNonce(nonce);
    const created = await discordRequest(this.config, "POST", "/channels/" + channelId + "/messages", { content: failureText("discord", event.operation), nonce, allowed_mentions: { parse: [], replied_user: false }, ...(deleted ? {} : { message_reference: { message_id: message.discordId, fail_if_not_exists: false } }) }) as { id?: string } | null;
    if (!created?.id) return;
    this.echo.rememberDiscord(created.id);
    if (!deleted) this.failed.set(message.discordId, { channelId, noticeId: created.id });
    while (this.failed.size > 200) this.failed.delete(this.failed.keys().next().value as string);
  }

  private async settleFailure(discordId: string): Promise<void> {
    const failed = this.failed.get(discordId);
    if (!failed || !this.links.byDiscord(discordId)) return;
    this.failed.delete(discordId);
    try {
      await discordRequest(this.config, "DELETE", this.reactionPath(failed.channelId, discordId, FAILURE_MARK));
      await discordRequest(this.config, "DELETE", "/channels/" + failed.channelId + "/messages/" + failed.noticeId);
    } catch (error) { this.logger.warn("failure notice not cleared", { message: error instanceof Error ? error.message.slice(0, 160) : String(error) }); }
  }

  async subscribe(handler: (event: CanonicalEvent) => Promise<void>): Promise<() => Promise<void>> {
    this.handler = handler;
    await this.startClient();
    this.watchdog = setInterval(() => { void this.watch(); }, 2000);
    this.watchdog.unref();
    return async () => {
      if (this.watchdog) { clearInterval(this.watchdog); this.watchdog = null; }
      this.handler = null;
      if (this.aliveTimer) { clearInterval(this.aliveTimer); this.aliveTimer = null; }
      this.missedDeletes.close();
      await this.client?.destroy();
      this.client = null;
    };
  }

  private async startClient(): Promise<void> {
    const handler = this.handler;
    if (!handler) return;
    const client = new Client({ intents: gatewayIntents(this.config), partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User], presence: BOT_PRESENCE });
    this.client = client;
    client.on(Events.Raw, (packet: { t?: string | null }) => { if (packet.t) trafficMeter.gatewayEvent(packet.t); });
    client.rest?.on("response", (request) => { trafficMeter.restCall(request.method, request.path); });
    let ready = false;
    const publish = async (event: CanonicalEvent) => {
      if (!ready) return;
      try { await handler(event); } catch (error) { this.logger.error("discord event degraded", { operation: event.operation, message: error instanceof Error ? error.message : String(error) }); }
    };
    client.on(Events.ClientReady, () => {
      ready = true;
      this.lastReadyAt = Date.now();
      this.recoveringSince = null;
      this.recoverMissed(client, publish);
      const known = client.guilds.cache.get(this.config.discordGuildId)?.presences.cache;
      setTimeout(() => { void (async () => { for (const presence of customStatusHolders([...(known?.values() ?? [])] as unknown as CustomHolder[])) await publish(this.presenceEvent(presence as unknown as Presence)); })(); }, 30000).unref();
    });
    client.on(Events.ShardDisconnect, () => { this.gatewayDisconnects += 1; this.recoveringSince ??= Date.now(); });
    client.on(Events.ShardReconnecting, () => { this.gatewayReconnecting += 1; this.recoveringSince ??= Date.now(); });
    client.on(Events.ShardResume, () => { this.gatewayResumes += 1; this.recoveringSince = null; });
    client.on(Events.ChannelCreate, async (channel: Channel) => { await publish(this.channelEvent(channel, "room.create")); });
    client.on(Events.ChannelUpdate, async (channel: Channel) => { await publish(this.channelEvent(channel, "room.rename")); });
    client.on(Events.ChannelDelete, async (channel: Channel) => { await publish(this.channelEvent(channel, "room.delete")); });
    client.on(Events.MessageCreate, async (message: GatewayMessageLike) => {
      if (isDirect(message as { guildId?: string | null })) { await this.answerDirect(message); return; }
      await this.publishGatewayMessage(message, "message.create", publish);
    });
    client.on(Events.MessageUpdate, async (_before, after) => { if (!isDirect(after as { guildId?: string | null })) await this.publishGatewayMessage(after as unknown as GatewayMessageLike, "message.correction", publish); });
    for (const change of [Events.ChannelCreate, Events.ChannelUpdate, Events.ChannelDelete, Events.GuildRoleUpdate] as const) client.on(change, () => { forgetGuildChannels(); this.accessChanged?.(); });
    client.on(Events.GuildMemberAdd, () => { this.members.invalidate(); });
    client.on(Events.GuildMemberUpdate, async (_old, member) => {
      this.members.invalidate();
      const userId = String(member?.id ?? "");
      if (!userId || String(member?.guild?.id ?? this.config.discordGuildId) !== this.config.discordGuildId || !this.profiles.known(userId)) return;
      const profile = this.profiles.remember(userId, { username: member.user?.username, globalName: member.user?.globalName, userAvatar: member.user?.avatar, memberKnown: true, nick: member.nickname, guildAvatar: member.avatar });
      await publish(this.profileEvent(userId, profile));
    });
    client.on(Events.MessageDelete, async (message) => { if (!isDirect(message as { guildId?: string | null })) await publish(this.deleteEvent(message as unknown as GatewayMessageLike)); });
    watchRemovals(client as unknown as RemovalSource, this.config.discordGuildId, publish, (channelId) => client.channels.cache.has(channelId));
    client.on(Events.MessageReactionAdd, async (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => { await this.publishReaction(reaction, user, false, publish); });
    client.on(Events.MessageReactionRemove, async (reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser) => { await this.publishReaction(reaction, user, true, publish); });
    client.on(Events.ThreadCreate, async (thread: AnyThreadChannel, newlyCreated: boolean) => { if (newlyCreated) await this.publishThreadNotice(thread, "created", "🧵 new thread: " + thread.name, publish); });
    client.on(Events.ThreadUpdate, async (before: AnyThreadChannel, after: AnyThreadChannel) => {
      if (before.archived !== after.archived) await this.publishThreadNotice(after, "archived:" + String(after.archived), (after.archived ? "🗄️ thread archived: " : "📂 thread reopened: ") + after.name, publish);
      if (before.locked !== after.locked) await this.publishThreadNotice(after, "locked:" + String(after.locked), (after.locked ? "🔒 thread locked: " : "🔓 thread unlocked: ") + after.name, publish);
    });
    client.on(Events.TypingStart, (typing: Typing) => { this.typed(typing); });
    client.on(Events.PresenceUpdate, async (oldPresence: Presence | null, newPresence: Presence) => {
      const presence = newPresence ?? oldPresence;
      if (!presence) return;
      await publish(this.presenceEvent(presence));
    });
    client.on(Events.VoiceStateUpdate, async (oldState: VoiceState, newState: VoiceState) => { const state = newState ?? oldState; if (!state) return; this.voiceStateUpdates += 1; this.lastVoiceStateUpdateAt = Date.now(); this.emitGuestState(newState ?? null, oldState ?? null); if (oldState?.channelId === newState?.channelId) return; await publish(this.voiceEvent(state)); });
    client.on(Events.GuildBanAdd, (ban) => { if (ban.guild.id === this.config.discordGuildId) this.linkedEvents?.banEvent(ban.user.id, true); });
    client.on(Events.GuildBanRemove, (ban) => { if (ban.guild.id === this.config.discordGuildId) this.linkedEvents?.banEvent(ban.user.id, false); });
    client.on(Events.GuildMemberUpdate, (_before, member) => { if (member.guild.id === this.config.discordGuildId) this.linkedEvents?.memberEvent(member.id, member.communicationDisabledUntilTimestamp); });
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
    this.missedDeletes.close();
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

  private async fetchMessageBody(channelId: string, messageId: string): Promise<MessageBody | null> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const fetched = await discordRequest(this.config, "GET", "/channels/" + channelId + "/messages/" + messageId) as MessageBody | null;
      if (fetched && !isEmptyParts(messageParts(fetched))) return fetched;
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    }
    return null;
  }

  private async mentionRefs(content: string, message: GatewayMessageLike): Promise<MentionRef[]> {
    const hinted = new Map(Array.from(message.mentions?.users?.values() ?? []).map((user) => { const named = user as { id?: string; globalName?: string | null; username?: string; avatar?: string | null }; return [String(named.id), { username: named.username ?? null, globalName: named.globalName ?? null, userAvatar: named.avatar ?? null }] as const; }));
    const ids = [...new Set([...[...content.matchAll(/<@!?(\d{17,20})>/g)].map((match) => match[1]), ...hinted.keys()])].slice(0, MENTION_LIMIT);
    const refs = await Promise.all(ids.map(async (userId) => {
      const profile = await this.profiles.resolve(userId, hinted.get(userId) ?? {});
      return profile.name === userId ? null : { userId, name: profile.name, avatarUrl: profile.avatarUrl };
    }));
    return refs.filter((ref) => ref !== null);
  }

  private render(text: string, message: GatewayMessageLike, refs: MentionRef[] = []): string {
    const guild = this.client?.guilds.cache.get(this.config.discordGuildId);
    const mentioned = new Map(Array.from(message.mentions?.users?.values() ?? []).map((user) => { const named = user as { id?: string; globalName?: string | null; username?: string }; return [String(named.id), String(named.globalName || named.username || "")] as [string, string]; }));
    return renderTokens(text, {
      user: (id) => refs.find((ref) => ref.userId === id)?.name ?? guild?.members.cache.get(id)?.displayName ?? (mentioned.get(id) || null),
      channel: (id) => { const known = guild?.channels.cache.get(id); const home = known?.isThread() ? String(known.parentId) : id; return this.mapping.carries(home) ? known?.name ?? this.mapping.getRoomByDiscordId(id)?.name ?? null : null; },
      role: (id) => guild?.roles.cache.get(id)?.name ?? null
    });
  }

  private async replyContext(channelId: string, messageId: string, source: GatewayMessageLike): Promise<ReplyContext | null> {
    const link = this.links.byDiscord(messageId);
    if (link?.name && link.text) return { name: link.name, text: excerpt(link.text) };
    try {
      const body = await discordRequest(this.config, "GET", "/channels/" + channelId + "/messages/" + messageId) as MessageBody & { author?: { username?: string; global_name?: string | null } };
      return { name: String(body.author?.global_name || body.author?.username || ""), text: excerpt(this.render(composeText(messageParts(body)).content, source)) };
    } catch {
      return null;
    }
  }

  private async publishGatewayMessage(message: GatewayMessageLike, operation: "message.create" | "message.correction", publish: (event: CanonicalEvent) => Promise<void>): Promise<void> {
    const id = String(message.id ?? "");
    const correction = operation === "message.correction";
    if (!id || this.isBridgeEcho(message) || (!correction && this.echo.isDiscordSeen(id))) return;
    if (correction && !message.editedTimestamp) return;
    const type = Number(message.type ?? 0);
    if (!BRIDGED_MESSAGE_TYPES.has(type)) return;
    if (type === PIN_MESSAGE_TYPE && quietPin(String(message.author?.id ?? ""), String(this.client?.user?.id ?? ""), Boolean(this.links.byDiscord(String(message.reference?.messageId ?? ""))))) return;
    const channelId = String(message.channelId ?? message.channel?.id ?? "");
    const holder = this.client?.channels.cache.get(channelId) ?? message.channel;
    const scope = isThreadChannel(holder) ? this.scopeOf(channelId, holder) : undefined;
    if (scope === null || !this.mapping.carries(scope?.parentId ?? channelId)) return;
    let parts = messageParts(message);
    if (type === PIN_MESSAGE_TYPE) parts = { content: "📌 pinned a message to this channel", attachments: [], stickers: [], embeds: [] };
    if (isEmptyParts(parts) || !message.author?.id) {
      const fetched = await this.fetchMessageBody(channelId, id);
      if (!fetched) return;
      parts = messageParts(fetched);
    }
    const composed = composeText(parts);
    if (!composed.content) return;
    this.echo.rememberDiscordSeen(id);
    const authorId = String(message.author?.id ?? "");
    const profile = authorId ? await this.profiles.resolve(authorId, hintFromGatewayMessage(message)) : undefined;
    const replyTo = message.reference?.messageId ? String(message.reference.messageId) : null;
    const context = replyTo ? await this.replyContext(channelId, replyTo, message) : null;
    const refs = await this.mentionRefs(composed.content, message);
    const rendered = this.render(composed.content, message, refs);
    await publish(this.messageEvent(message, scope?.parentId ?? channelId, operation, scope ? threadContent(this.config.discordGuildId, scope, id, rendered) : rendered, composed.media, context, refs, profile, scope?.threadId));
    if (correction) await this.settleFailure(id);
  }

  private async publishReaction(reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser, removed: boolean, publish: (event: CanonicalEvent) => Promise<void>): Promise<void> {
    const discordId = String(reaction.message.id);
    const userId = String(user.id);
    const emoji = { name: String(reaction.emoji.name ?? ""), id: reaction.emoji.id ?? null, animated: Boolean(reaction.emoji.animated) };
    const key = discordId + "|" + (emoji.id ? emoji.name + ":" + emoji.id : emoji.name);
    if (userId === this.client?.user?.id && this.ownReactions.has(key)) return;
    const linked = this.links.byDiscord(discordId);
    if (!linked || (!removed && (!this.mapping.carries(linked.channelId) || (linked.threadId && !await this.openThread(linked.threadId))))) return;
    const profile = await this.profiles.resolve(userId, { username: user.username ?? null, globalName: user.globalName ?? null, userAvatar: user.avatar ?? null });
    const payload: DiscordReaction = { discordId, channelId: String(reaction.message.channelId), userId, name: profile.name, avatarUrl: profile.avatarUrl, emoji, removed };
    await publish(createCanonicalEvent({ schemaVersion: 1, source: this.source, sourceId: key + "|" + userId, operation: "message.reaction", version: Date.now(), occurredAt: Date.now(), actor: bridgeActor(), room: null, payload: { reaction: payload }, suppressionKey: null, tracing: [this.source] }));
  }

  private async publishThreadNotice(thread: AnyThreadChannel, kind: string, text: string, publish: (event: CanonicalEvent) => Promise<void>): Promise<void> {
    const parentId = String(thread.parentId ?? "");
    const parent = parentId ? this.mapping.carriedByDiscordId(parentId) : undefined;
    if (!parent || (parent.type !== "text" && parent.type !== "announcement") || thread.guildId !== this.config.discordGuildId || !isPublicThread(thread as unknown as ThreadShape)) return;
    const now = Date.now();
    const author: ActorRef = { source: this.source, sourceUserId: NOTICE_AUTHOR, bridgePubkey: discordMessagePubkey(this.config, NOTICE_AUTHOR), displayName: "Discord notices", avatarUrl: null };
    const message: MessageRecord = { messageId: "notice-" + thread.id + "-" + kind, discordId: null, zellousEventId: null, roomId: "room-" + parentId, author, content: text + " https://discord.com/channels/" + this.config.discordGuildId + "/" + thread.id, createdAt: now, editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 };
    await publish(createCanonicalEvent({ schemaVersion: 1, source: this.source, sourceId: thread.id + ":" + kind, operation: "message.create", version: now, occurredAt: now, actor: author, room: null, payload: { message }, suppressionKey: null, tracing: [this.source] }));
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

  private messageEvent(message: GatewayMessageLike, channelId: string, operation: "message.create" | "message.correction", content: string, media: RichAttachment | null, context: ReplyContext | null, refs: MentionRef[], profile?: DiscordProfile, threadId?: string): CanonicalEvent {
    const room = mapDiscordChannelToRoom({ id: channelId, type: 0, name: "channel" }, this.config.zellousServerId, this.config.discordGuildId);
    const gateway = mapGatewayMessageToDiscordLike({ ...message, id: String(message.id), channelId, content, attachments: null });
    const actor: ActorRef = { source: this.source, sourceUserId: gateway.author.id, bridgePubkey: discordMessagePubkey(this.config, gateway.author.id), displayName: profile?.name ?? gateway.author.username, avatarUrl: profile?.avatarUrl ?? null };
    const mapped: MessageRecord = { ...mapDiscordMessageToMessage(gateway, room, actor), replyTo: message.reference?.messageId ? String(message.reference.messageId) : null, replyContext: context, mentionRefs: refs, mentions: refs.map((ref) => ref.userId), attachments: media ? [{ url: media.url, mime: media.mime, size: media.size, name: media.name || null, width: null, height: null, durationMs: null }] : [] };
    if (threadId) mapped.threadId = threadId;
    const nativeId = String(message.id);
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: nativeId,
      operation,
      version: operation === "message.correction" ? Number(message.editedTimestamp) : stableDiscordVersion(nativeId),
      occurredAt: mapped.createdAt,
      actor,
      room: null,
      payload: { message: mapped },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private deleteEvent(message: GatewayMessageLike): CanonicalEvent {
    const id = String(message.id);
    const channelId = String(message.channelId ?? message.channel?.id ?? "");
    const author: ActorRef = { source: this.source, sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null };
    const record: MessageRecord = { messageId: "message-" + id, discordId: id, zellousEventId: null, roomId: "room-" + channelId, author, content: "", createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: true, contentVersion: 2 };
    return createCanonicalEvent({ schemaVersion: 1, source: this.source, sourceId: id, operation: "message.delete", version: stableDiscordVersion(id), occurredAt: Date.now(), actor: author, room: null, payload: { message: record }, suppressionKey: null, tracing: [this.source] });
  }

  private async openThreadIds(client: Client): Promise<string[]> {
    const guild = client.guilds.cache.get(this.config.discordGuildId);
    const active = await guild?.channels.fetchActiveThreads().catch(() => null);
    return [...(active?.threads.values() ?? [])].filter((thread) => this.scopeOf(thread.id, thread as unknown as ThreadShape) !== null).map((thread) => thread.id);
  }

  private gapPorts(client: Client, places: () => Promise<string[]>, publish: (event: CanonicalEvent) => Promise<void>): GapPorts<GapGatewayMessage> {
    const box = async (place: string): Promise<GapMessages> => ((await client.channels.fetch(place)) as unknown as { messages: GapMessages }).messages;
    const self = String(client.user?.id ?? "");
    return {
      places,
      recent: async (place) => [...(await (await box(place)).fetch({ limit: GAP_FETCH })).values()].reverse(),
      mirrored: (place) => this.links.fromDiscordIn(place),
      linked: (messageId) => this.links.byDiscord(messageId) !== null,
      gone: async (place, messageId) => {
        try { await (await box(place)).fetch({ message: messageId, force: true }); return false; }
        catch (error) { return Number((error as { code?: number }).code) === UNKNOWN_MESSAGE; }
      },
      actual: async (message) => {
        const found: GapReaction[] = [];
        for (const reaction of message.reactions.cache.values()) {
          const emoji = reaction.emoji.id ? reaction.emoji.name + ":" + reaction.emoji.id : String(reaction.emoji.name ?? "");
          const users = await reaction.users.fetch({ limit: 100 });
          if (users.size >= 100) return null;
          for (const user of users.values()) {
            if (user.id === self && (emoji === FAILURE_MARK || this.links.findReactions((item) => item.origin === "zellous" && item.discordId === message.id && item.emoji === emoji).length > 0)) continue;
            found.push({ userId: user.id, emoji });
          }
        }
        return found;
      },
      bridged: (messageId) => this.links.findReactions((item) => item.origin === "discord" && item.discordId === messageId).map((item) => ({ userId: String(item.discordUserId), emoji: item.emoji })),
      edit: async (message) => { if (this.links.byDiscord(message.id)?.origin === "discord") await this.publishGatewayMessage(message as unknown as GatewayMessageLike, "message.correction", publish); },
      remove: async (place, messageId) => { await publish(this.deleteEvent({ id: messageId, channelId: place } as unknown as GatewayMessageLike)); },
      react: async (place, message, item, removed) => {
        const [name, id] = item.emoji.split(":");
        const user = await client.users.fetch(item.userId);
        await this.publishReaction({ message: { id: message.id, channelId: place }, emoji: { name, id: id ?? null, animated: false } } as unknown as MessageReaction, user, removed, publish);
      },
      failed: (place, message) => this.logger.warn("missed changes not read", { channelId: place, message: message.slice(0, 160) })
    };
  }

  private recoverMissed(client: Client, publish: (event: CanonicalEvent) => Promise<void>): void {
    const catchUp = this.catchUp;
    if (!catchUp) return;
    const stopped = catchUp.lastAlive();
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    const alive = (): void => { if (client.isReady() && this.recoveringSince === null) catchUp.mark(); };
    const settle = (): void => { this.aliveTimer = setInterval(alive, 3000); this.aliveTimer.unref(); alive(); };
    const places = async (): Promise<string[]> => [...(await this.chatChannelIds()).filter((id) => this.mapping.carriedByDiscordId(id)), ...await this.openThreadIds(client)];
    void catchUp.run(stopped, {
      channels: places,
      after: async (channelId, messageId) => {
        const channel = await client.channels.fetch(channelId) as unknown as { messages: { fetch(options: { after: string; limit: number }): Promise<Map<string, GatewayMessageLike & { id: string }>> } };
        return [...(await channel.messages.fetch({ after: messageId, limit: 100 })).values()].reverse();
      },
      known: (messageId) => this.links.byDiscord(messageId) !== null,
      deliver: (message) => this.publishGatewayMessage(message, "message.create", publish),
      failed: (channelId, message) => this.logger.warn("missed messages not read", { channelId, message: message.slice(0, 160) })
    }).then(async (count) => {
      if (stopped === null) return;
      this.logger.info("missed discord messages checked", { recovered: count, downSeconds: Math.round((Date.now() - stopped) / 1000) });
      const ports = this.gapPorts(client, places, publish);
      const changes = await replayGap(Math.max(stopped - CATCHUP_OVERLAP_MS, Date.now() - CATCHUP_MAX_MS), { ...ports, defer: (place, id) => { this.missedDeletes.add(ports, place, id); } });
      this.replayed += changes.edits + changes.deletes + changes.reactions;
      this.logger.info("missed discord changes checked", { ...changes });
    })
      .catch((error: unknown) => this.logger.warn("missed message recovery failed", { message: error instanceof Error ? error.message : String(error) }))
      .finally(settle);
  }

  deletionBacklog(): { left: number; removed: number; abandoned: number } {
    return { left: this.missedDeletes.left(), removed: this.missedDeletes.removed, abandoned: this.missedDeletes.abandoned };
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [{ name: "bridge.missed_deletions_left", value: this.missedDeletes.left(), kind: "gauge" }, { name: "bridge.missed_deletions_abandoned", value: this.missedDeletes.abandoned, kind: "counter" }, { name: "bridge.missed_messages_recovered", value: this.catchUp?.recovered ?? 0, kind: "counter" }, { name: "bridge.missed_changes_replayed", value: this.replayed, kind: "counter" }, { name: "bridge.direct_hints", value: this.directHints.sent, kind: "counter" }];
  }

  private async answerDirect(message: GatewayMessageLike): Promise<void> {
    const author = message.author as { id?: string; bot?: boolean } | null | undefined;
    if (!author || author.bot || !this.directHints.claim(String(author.id ?? ""))) return;
    try { await this.postNotice(String(message.channelId ?? message.channel?.id ?? ""), DIRECT_HINT); }
    catch (error) { this.logger.warn("direct message hint not sent", { message: error instanceof Error ? error.message.slice(0, 160) : String(error) }); }
  }

  private scopeOf(threadId: string, thread: ThreadShape): ThreadScope | null {
    return mirrorScope(threadId, thread, this.config.discordGuildId, (parentId) => this.mapping.carriedByDiscordId(parentId)?.type ?? null);
  }

  private async openThread(threadId: string): Promise<boolean> {
    const channel = this.client?.channels.cache.get(threadId) ?? await this.client?.channels.fetch(threadId).catch(() => null);
    return isThreadChannel(channel) && this.scopeOf(threadId, channel) !== null;
  }

  private placeOf(discordId: string, channelId: string): string {
    return this.links.byDiscord(discordId)?.threadId ?? channelId;
  }

  onTyping(listener: (typist: DiscordTypist) => void): void {
    this.typingListener = listener;
  }

  async startTyping(channelId: string): Promise<void> {
    await discordRequest(this.config, "POST", "/channels/" + channelId + "/typing");
  }

  private typed(typing: Typing): void {
    const userId = String(typing.user?.id ?? "");
    if (!this.typingListener || !userId || userId === this.client?.user?.id || typing.guild?.id !== this.config.discordGuildId) return;
    const member = typing.member as { nickname?: string | null; avatar?: string | null } | null;
    const user = typing.user as { username?: string | null; globalName?: string | null; avatar?: string | null };
    const profile = profileFromParts(this.config.discordGuildId, userId, { username: user.username ?? null, globalName: user.globalName ?? null, userAvatar: user.avatar ?? null, memberKnown: Boolean(member), nick: member?.nickname ?? null, guildAvatar: member?.avatar ?? null });
    this.typingListener({ userId, channelId: String(typing.channel?.id ?? ""), name: user.username ? profile.name : "", avatarUrl: profile.avatarUrl });
  }

  private presenceEvent(presence: Presence): CanonicalEvent {
    const mapped = mapDiscordPresenceToPresence(String(presence.userId ?? presence.user?.id ?? ""), String(presence.status ?? "online"), null, false, false, customStatusText(presence.activities as unknown as Parameters<typeof customStatusText>[0]));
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
