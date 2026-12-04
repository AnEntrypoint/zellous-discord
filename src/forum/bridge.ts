import type { Event, Filter } from "nostr-tools";
import { discordRequest } from "../adapters/discord.js";
import type { DiscordAuthorBar } from "../live/discord-authors.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { discordMessageKey, discordProfileEvent, liveClientAuthor, parseAttribution, visibleDiscordContent } from "../live/source.js";
import { publicKeyHex } from "../identity.js";
import { ProfileResolver, type DiscordMemberBody, type DiscordProfile } from "../live/profile.js";
import { buildForumPost, buildForumReply, forumRoots, isBridgeEvent, postRootOf, replyTargetOf, snowflakeMs, threadName } from "./events.js";
import type { ForumStore } from "./store.js";
import type { TextBar } from "../live/text-moderation.js";
import type { ZellousRules } from "../live/room-rules.js";

export interface ForumPool {
  publish(event: Event): unknown;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: () => void): unknown;
  unsubscribe?(id: string): unknown;
}

export type DiscordCall = (config: Config, method: string, path: string, body?: unknown) => Promise<unknown>;

interface DiscordUser { id: string; username: string; global_name?: string | null; avatar?: string | null; bot?: boolean }
interface DiscordMessage { id: string; type: number; content: string; author: DiscordUser; attachments?: Array<{ url: string }> }
interface DiscordThread { id: string; name: string; parent_id: string }

const NEW_THREADS_PER_POLL = 10;
const NEW_REPLIES_PER_POLL = 60;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ForumCopies {
  record(discordId: string, zellousId: string, userId: string, threadId: string): void;
  removed(discordId: string, threadId: string): boolean;
}

export function discordUsername(user: DiscordUser): string {
  return String(user.global_name || user.username || user.id);
}

export function messageBody(message: DiscordMessage): string {
  const links = (message.attachments ?? []).map((item) => item.url);
  return [message.content, ...links].filter(Boolean).join("\n");
}

export class ForumBridge {
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private readonly inflight = new Set<string>();
  private readonly waiting = new Map<string, Event[]>();
  private readonly subscriptions: string[] = [];
  private readonly profiles: ProfileResolver;

  rules: Pick<ZellousRules, "settled" | "refused"> | null = null;
  copies: ForumCopies | null = null;

  constructor(
    private readonly config: Config,
    private readonly serverId: string,
    private readonly logger: Logger,
    private readonly pool: ForumPool,
    private readonly forumIds: () => string[],
    private readonly store: ForumStore,
    private readonly call: DiscordCall = discordRequest,
    private readonly pause: (ms: number) => Promise<void> = sleep,
    private readonly names: { resolve(pubkey: string): Promise<string> } | null = null,
    private readonly moderation: TextBar | null = null,
    private readonly authors: DiscordAuthorBar | null = null
  ) {
    this.profiles = new ProfileResolver(config, async (userId) => {
      try { return await this.call(config, "GET", "/guilds/" + config.discordGuildId + "/members/" + userId) as DiscordMemberBody; } catch { return null; }
    });
  }

  private identity(user: DiscordUser): Promise<DiscordProfile> {
    return this.profiles.resolve(user.id, { username: user.username, globalName: user.global_name, userAvatar: user.avatar });
  }

  start(): void {
    const ids = this.forumIds();
    const since = Math.floor(this.store.startedAt() / 1000) - 60;
    if (ids.length > 0) {
      const roots = [...forumRoots(this.serverId, ids).keys()];
      this.pool.subscribe("zdb-forum-posts", [{ kinds: [11], "#e": roots, since }], (event) => { void this.onZellousPost(event); });
      this.pool.subscribe("zdb-forum-replies", [{ kinds: [1111], "#k": ["11"], since }], (event) => { void this.onZellousReply(event); });
      this.subscriptions.push("zdb-forum-posts", "zdb-forum-replies");
    }
    void this.pollDiscord();
    this.timer = setInterval(() => { void this.pollDiscord(); }, 30000);
    this.logger.info("forum bridge started", { forums: ids.length, known: this.store.counts() });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const id of this.subscriptions) this.pool.unsubscribe?.(id);
  }

  private async threadsOf(forumId: string): Promise<DiscordThread[]> {
    const found = new Map<string, DiscordThread>();
    const active = await this.call(this.config, "GET", "/guilds/" + this.config.discordGuildId + "/threads/active") as { threads?: DiscordThread[] };
    for (const thread of active.threads ?? []) if (thread.parent_id === forumId) found.set(thread.id, thread);
    let before = "";
    for (let page = 0; page < 3; page += 1) {
      const archived = await this.call(this.config, "GET", "/channels/" + forumId + "/threads/archived/public?limit=100" + (before ? "&before=" + encodeURIComponent(before) : "")) as { threads?: Array<DiscordThread & { thread_metadata?: { archive_timestamp?: string } }>; has_more?: boolean };
      for (const thread of archived.threads ?? []) found.set(thread.id, thread);
      const last = (archived.threads ?? []).at(-1);
      if (!archived.has_more || !last?.thread_metadata?.archive_timestamp) break;
      before = last.thread_metadata.archive_timestamp;
    }
    return [...found.values()].sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1));
  }

  async pollDiscord(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    let newThreads = 0;
    let newReplies = 0;
    try {
      await this.authors?.settled();
      await this.rules?.settled();
      const all: Array<{ thread: DiscordThread; forumId: string }> = [];
      for (const forumId of this.forumIds()) for (const thread of await this.threadsOf(forumId)) all.push({ thread, forumId });
      all.sort((a, b) => (BigInt(b.thread.id) > BigInt(a.thread.id) ? 1 : -1));
      const fresh = all.filter((item) => !this.store.thread(item.thread.id) && !this.store.threadRefused(item.thread.id)).slice(0, NEW_THREADS_PER_POLL);
      for (const item of fresh) if (await this.mirrorThread(item.thread, item.forumId)) newThreads += 1;
      for (const item of all) {
        if (newReplies >= NEW_REPLIES_PER_POLL) break;
        if (this.store.thread(item.thread.id)) newReplies += await this.mirrorReplies(item.thread.id, NEW_REPLIES_PER_POLL - newReplies);
      }
    } catch (error) {
      this.logger.warn("forum poll degraded", { message: error instanceof Error ? error.message : String(error) });
    } finally { this.polling = false; }
    if (newThreads + newReplies > 0) this.logger.info("forum mirrored to zellous", { threads: newThreads, replies: newReplies });
  }

  private async mirrorThread(thread: DiscordThread, forumId: string) {
    const starter = await this.call(this.config, "GET", "/channels/" + thread.id + "/messages/" + thread.id).catch(() => null) as DiscordMessage | null;
    if (!starter) return null;
    if (this.store.messageMirrored(starter.id)) return null;
    const profile = await this.identity(starter.author);
    const username = profile.name;
    const key = discordMessageKey(this.config, starter.author.id);
    await this.authors?.prepare(publicKeyHex(key));
    if (this.authors?.refused(publicKeyHex(key), forumId, "forum-post", { id: starter.id, at: Math.floor(Date.now() / 1000), content: thread.name + "\n" + messageBody(starter) })) { this.store.refuseThread(thread.id); return null; }
    if (this.copies?.removed(starter.id, thread.id)) return null;
    const event = buildForumPost(key, this.serverId, forumId, thread.name, messageBody(starter) || thread.name, username, Math.floor(snowflakeMs(thread.id) / 1000), profile.avatarUrl);
    await Promise.all([this.pool.publish(discordProfileEvent(key, username, profile.avatarUrl)), this.pool.publish(event)]);
    const record = { threadId: thread.id, forumId, postId: String(event.id), postPubkey: String(event.pubkey), origin: "discord" as const, lastMessageId: starter.id };
    this.store.rememberThread(record);
    this.copies?.record(starter.id, String(event.id), starter.author.id, thread.id);
    await this.pause(700);
    return record;
  }

  private async mirrorReplies(threadId: string, budget: number): Promise<number> {
    if (budget <= 0) return 0;
    const record = this.store.thread(threadId);
    if (!record) return 0;
    const messages = await this.call(this.config, "GET", "/channels/" + threadId + "/messages?after=" + record.lastMessageId + "&limit=100").catch(() => []) as DiscordMessage[];
    const ordered = [...messages].sort((a, b) => (BigInt(a.id) > BigInt(b.id) ? 1 : -1));
    let mirrored = 0;
    for (const message of ordered) {
      if (mirrored >= budget) break;
      if (message.id !== threadId && (message.type === 0 || message.type === 19) && !this.store.messageMirrored(message.id) && !this.store.replyMirrored(message.id)) {
        const profile = await this.identity(message.author);
        const username = profile.name;
        const key = discordMessageKey(this.config, message.author.id);
        const body = messageBody(message);
        if (body) await this.authors?.prepare(publicKeyHex(key));
        if (body && !this.copies?.removed(message.id, threadId) && !this.authors?.refused(publicKeyHex(key), record.forumId, "forum-reply", { id: message.id, at: Math.floor(Date.now() / 1000), content: body })) {
          const event = buildForumReply(key, record.postId, record.postPubkey, body, username, Math.floor(snowflakeMs(message.id) / 1000), profile.avatarUrl);
          await Promise.all([this.pool.publish(discordProfileEvent(key, username, profile.avatarUrl)), this.pool.publish(event)]);
          this.store.rememberReply(message.id, String(event.id));
          this.copies?.record(message.id, String(event.id), message.author.id, threadId);
          mirrored += 1;
          await this.pause(700);
        }
      }
      this.store.advance(threadId, message.id);
    }
    return mirrored;
  }

  private async authorOf(event: Event): Promise<string> {
    const attributed = parseAttribution(event.tags ?? []);
    if (attributed) return attributed;
    return this.names ? await this.names.resolve(String(event.pubkey)) : liveClientAuthor(String(event.pubkey));
  }

  async onZellousPost(event: Event): Promise<void> {
    const id = String(event.id);
    if (isBridgeEvent(event) || this.inflight.has(id) || this.store.threadForPost(id)) return;
    if (Number(event.created_at) < Math.floor(this.store.startedAt() / 1000) - 60) return;
    const forumId = forumRoots(this.serverId, this.forumIds()).get(postRootOf(event));
    if (!forumId) return;
    this.inflight.add(id);
    await this.rules?.settled();
    if (await this.moderation?.barred(String(event.pubkey), "forum-post") || this.rules?.refused(event, forumId, "forum-post")) { this.waiting.delete(id); return; }
    try {
      const title = String((event.tags ?? []).find((tag: string[]) => tag[0] === "title")?.[1] ?? "untitled");
      const username = await this.authorOf(event);
      const content = visibleDiscordContent(username, String(event.content || title));
      const created = await this.call(this.config, "POST", "/channels/" + forumId + "/threads", { name: threadName(title), auto_archive_duration: 10080, message: { content, allowed_mentions: { parse: [] } } }) as { id: string };
      this.store.rememberMirroredMessage(created.id);
      this.store.rememberThread({ threadId: created.id, forumId, postId: id, postPubkey: String(event.pubkey), origin: "zellous", lastMessageId: created.id });
      this.logger.info("forum post mirrored to discord", { forumId, threadId: created.id });
      const queued = this.waiting.get(id) ?? [];
      this.waiting.delete(id);
      for (const reply of queued) await this.onZellousReply(reply);
    } catch (error) {
      this.inflight.delete(id);
      this.logger.warn("forum post to discord degraded", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  async onZellousReply(event: Event): Promise<void> {
    const id = String(event.id);
    if (isBridgeEvent(event) || this.inflight.has(id) || this.store.replyMirrored(id)) return;
    const target = replyTargetOf(event);
    const record = this.store.threadForPost(target);
    if (!record) {
      if (Number(event.created_at) >= Math.floor(this.store.startedAt() / 1000) - 60 && (this.waiting.size < 200 || this.waiting.has(target))) this.waiting.set(target, [...(this.waiting.get(target) ?? []), event]);
      return;
    }
    if (!this.forumIds().includes(record.forumId)) return;
    this.inflight.add(id);
    await this.rules?.settled();
    if (await this.moderation?.barred(String(event.pubkey), "forum-reply") || this.rules?.refused(event, record.forumId, "forum-reply")) return;
    try {
      const username = await this.authorOf(event);
      const created = await this.call(this.config, "POST", "/channels/" + record.threadId + "/messages", { content: visibleDiscordContent(username, String(event.content)), allowed_mentions: { parse: [] } }) as { id: string };
      this.store.rememberMirroredMessage(created.id);
      this.store.rememberReply(id, created.id);
      this.logger.info("forum reply mirrored to discord", { threadId: record.threadId });
    } catch (error) {
      this.inflight.delete(id);
      this.logger.warn("forum reply to discord degraded", { message: error instanceof Error ? error.message : String(error) });
    }
  }
}

export function forumKeyPubkey(config: Config, userId: string): string {
  return publicKeyHex(discordMessageKey(config, userId));
}
