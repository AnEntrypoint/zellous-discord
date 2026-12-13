import { identityLinks } from "./identity-links.js";
import { join } from "node:path";
import type { DiscordAuthors } from "./discord-authors.js";
import { withWork } from "./work.js";
import type { StaffDeletions } from "./staff-deletions.js";
import { finalizeEvent, verifyEvent, type Event } from "nostr-tools/pure";
import { channelHash, dtag } from "../nostr.js";
import type { Config } from "../config.js";
import { bridgeSecretKey, ownerHex, publicKeyHex } from "../identity.js";
import type { Logger } from "../logger.js";
import type { BridgeEchoStore } from "../sync/echo.js";
import type { DiscordReaction, MessageRecord, ZellousReaction } from "../types.js";
import type { WirePool } from "../wireweave-types.js";
import type { MessageLinks, MessageLink } from "./links.js";
import { RemovalIndex, type Copy } from "./removal-index.js";
import { linkedPubkeys, mentionTag } from "./mentions.js";
import { failureText, NoticeLimit } from "./failure.js";
import { confirmedPublish, publishWithRetry } from "./publish-confirm.js";
import { reactionForZellous, replyPrefix } from "./render.js";
import { BRIDGE_TAG, bridgedMessageEvent, channelRoot, discordMessageKey, discordProfileEvent, EDIT_RETIRE } from "./source.js";

const PROFILE_REPEAT_MS = 6 * 60 * 60 * 1000;
const WATCH_LIMIT = 400;
const SIDE_REPLAY_S = 900;
const WATCH_DEBOUNCE_MS = 750;
const FAILURE_MARK = "⚠️";
const NOTICE_AUTHOR = "discord-notices";
export const PUBLISH_RETRY_MS = [4000, 15000];

export interface ZellousSideHandlers {
  reaction(reaction: ZellousReaction, createdAt: number): void;
  deletion(link: MessageLink, eventId: string, createdAt: number): void;
}

const CUSTOM_CAP = 60;
const RETRACTED_CAP = 5000;
const HOUR_MS = 60 * 60 * 1000;
const NOTICE_ID = /^notice-([0-9]{17,20})-/;

function threadOf(message: MessageRecord): string | undefined {
  return message.threadId ?? (message.discordId ? undefined : NOTICE_ID.exec(message.messageId)?.[1]);
}
export const DELETION_TARGETS = 100;

export class ZellousWriter {
  retryDelays: number[] = PUBLISH_RETRY_MS;
  private readonly failureLimit = new NoticeLimit();
  private readonly publishedProfiles = new Map<string, { key: string; at: number }>();
  edits = 0;
  private statusesSent = 0;
  deletes = 0;
  private readonly retracted = new Set<string>();
  private readonly inFlight = new Map<string, () => void>();
  private readonly removedThreads = new Set<string>();
  private threadRemovals: Array<{ at: number; count: number }> = [];
  private copyIndex: RemovalIndex | null = null;

  get copies(): RemovalIndex {
    return this.copyIndex ??= new RemovalIndex(this.config.bridgeStateDir ? join(this.config.bridgeStateDir, "removal-index.jsonl") : null);
  }
  reactionsSent = 0;
  roleSigner: () => Uint8Array | null = () => null;

  constructor(private readonly config: Config, private readonly serverId: string, private readonly pool: WirePool, private readonly echo: BridgeEchoStore, private readonly links: MessageLinks, private readonly logger: Logger, private readonly watchPool: Pick<WirePool, "subscribe" | "unsubscribe"> = pool) {}

  keyFor(userId: string): Uint8Array {
    return discordMessageKey(this.config, userId);
  }

  private send(event: Event): void {
    this.echo.rememberZellous(String(event.id));
    this.pool.publish(event);
  }

  private deletion(secretKey: Uint8Array, targets: string | string[], reason = "deleted"): Event {
    return finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [...[targets].flat().map((target) => ["e", target]), ["t", BRIDGE_TAG]], content: reason }, secretKey);
  }

  private readonly customs = new Map<string, { status: string; custom: string }>();
  private readonly sentCustoms = new Map<string, string>();

  presence(userId: string, status: string, custom: string): void {
    this.customs.set(userId, { status, custom: custom.trim().slice(0, CUSTOM_CAP) });
    this.flushPresence(userId);
  }

  private flushPresence(userId: string): void {
    const current = this.customs.get(userId);
    if (!current || !(this.publishedProfiles.has(userId) || this.links.authored(userId))) return;
    const sent = this.sentCustoms.get(userId) ?? "";
    if (current.custom === sent) return;
    this.sentCustoms.set(userId, current.custom);
    this.statusesSent += 1;
    this.pool.publish(finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", dtag("presence", "status")], ["t", BRIDGE_TAG]], content: JSON.stringify({ status: current.status, custom: current.custom }) }, this.keyFor(userId)));
  }

  publishProfile(userId: string, username: string, avatarUrl: string | null): void {
    const key = username + "|" + String(avatarUrl ?? "");
    const last = this.publishedProfiles.get(userId);
    if (last && last.key === key && Date.now() - last.at < PROFILE_REPEAT_MS) return;
    this.publishedProfiles.set(userId, { key, at: Date.now() });
    this.pool.publish(discordProfileEvent(this.keyFor(userId), username, avatarUrl));
    this.flushPresence(userId);
  }

  async message(message: MessageRecord, correction: boolean): Promise<void> {
    const discordId = String(message.discordId ?? "");
    const channelId = message.roomId.replace("room-", "");
    const existing = discordId ? this.links.byDiscord(discordId) : null;
    if (existing && (existing.origin !== "discord" || !correction || this.links.sameText(existing, message.content))) return;
    if (this.retracted.has(discordId)) return;
    const username = message.author.displayName || message.author.sourceUserId;
    const userId = message.author.sourceUserId || username;
    const secretKey = this.keyFor(userId);
    if (!existing && correction && this.heldBack.has(discordId)) return;
    await this.authors?.prepare(publicKeyHex(secretKey));
    if (this.authors?.refused(publicKeyHex(secretKey), channelId, existing ? "edit" : "message", { id: discordId || message.messageId, at: Math.floor(Date.now() / 1000), content: message.content })) {
      if (!existing && discordId) this.holdBack(discordId);
      return;
    }
    const extra: string[][] = [];
    const tagged = new Set<string>();
    const mention = (pubkey: string) => { if (pubkey && !tagged.has(pubkey)) { tagged.add(pubkey); extra.push(["p", pubkey]); } };
    for (const ref of message.mentionRefs ?? []) {
      for (const pubkey of [publicKeyHex(this.keyFor(ref.userId)), ...linkedPubkeys(identityLinks(this.config.bridgeStateDir).mentions, ref.userId)]) extra.push(mentionTag(pubkey, ref.name));
      this.publishProfile(ref.userId, ref.name, ref.avatarUrl);
    }
    let content = correction && !existing ? message.content + " (edited)" : message.content;
    const originalAt = Math.floor((existing ? existing.createdAt : Date.now()) / 1000);
    const rootId = existing ? existing.rootId ?? existing.zellousId : undefined;
    if (rootId) extra.push(["edit", rootId, String(originalAt)]);
    if (message.replyTo) {
      const parent = this.links.byDiscord(message.replyTo);
      if (parent?.origin === "zellous") mention(parent.authorPubkey);
      if (parent) extra.push(["e", parent.zellousId, "", "reply"]);
      else content = replyPrefix(message.replyContext?.name ?? "", message.replyContext?.text ?? "") + "\n" + content;
    }
    const media = message.attachments[0];
    if (media?.url && /^(image|video|audio)\//.test(media.mime)) extra.push(["imeta", "url " + media.url, "m " + media.mime, ...(media.size ? ["size " + String(media.size)] : [])]);
    if (correction) extra.push(["t", "bridge-correction"]);
    const zellousThread = existing?.zellousThread ?? (message.replyTo ? this.links.byDiscord(message.replyTo)?.zellousThread : undefined);
    const signed = await this.worked(bridgedMessageEvent(secretKey, zellousThread ? channelHash(this.serverId, zellousThread) : channelRoot(this.serverId, channelId), content, username, message.author.avatarUrl, extra, existing ? Math.max(originalAt, Math.floor(Date.now() / 1000)) : originalAt), secretKey, channelId);
    if (this.retracted.has(discordId)) return;
    const link: MessageLink = { zellousId: signed.id, discordIds: discordId ? [discordId] : [], channelId, origin: "discord", authorPubkey: signed.pubkey, discordUserId: userId, name: username, text: message.content, createdAt: originalAt * 1000, ...(rootId ? { rootId } : {}), ...(message.threadId ? { threadId: message.threadId } : {}), ...(zellousThread ? { zellousThread } : {}) };
    this.echo.rememberZellous(signed.id);
    if (existing) this.links.replace(existing.zellousId, link);
    else this.links.add(link);
    this.publishProfile(userId, username, message.author.avatarUrl);
    const delivered = await this.unlessRetracted(discordId, () => publishWithRetry(() => this.retracted.has(discordId) ? Promise.resolve(true) : confirmedPublish(this.pool, signed), this.retryDelays));
    if (this.retracted.has(discordId)) {
      if (existing) this.send(this.deletion(secretKey, existing.zellousId));
      return;
    }
    if (!delivered) {
      this.links.remove(signed.id);
      if (existing) this.links.add(existing);
      throw new Error("no relay accepted the bridged message");
    }
    this.copies.add({ discordId: discordId || message.messageId, zellousId: signed.id, userId, place: threadOf(message) ?? zellousThread ?? channelId, at: Date.now() });
    if (existing) {
      this.edits += 1;
      this.send(this.deletion(secretKey, existing.zellousId, EDIT_RETIRE));
    }
  }

  private async unlessRetracted(discordId: string, publish: () => Promise<boolean>): Promise<boolean> {
    if (!discordId) return publish();
    const gone = new Promise<boolean>((resolve) => { this.inFlight.set(discordId, () => resolve(true)); });
    try { return await Promise.race([publish(), gone]); } finally { this.inFlight.delete(discordId); }
  }

  discordDeleted(discordId: string): void {
    this.discordRemoved([discordId]);
  }

  discordRemoved(discordIds: string[]): number {
    const bySigner = new Map<string, { secretKey: Uint8Array; targets: string[] }>();
    let removed = 0;
    for (const discordId of discordIds) {
      this.retracted.add(discordId);
      if (this.retracted.size > RETRACTED_CAP) this.retracted.delete(this.retracted.values().next().value as string);
      this.inFlight.get(discordId)?.();
      const paired = this.links.byDiscord(discordId);
      const link = paired && paired.discordIds[0] === discordId ? paired : null;
      const copy = this.copies.get(discordId);
      if (!link && !copy) continue;
      let secretKey: Uint8Array;
      if (!link) secretKey = this.keyFor((copy as Copy).userId);
      else if (link.origin === "discord" && link.discordUserId) secretKey = this.keyFor(link.discordUserId);
      else {
        const roleKey = this.roleSigner();
        if (roleKey) secretKey = roleKey;
        else {
          secretKey = bridgeSecretKey(this.config);
          if (publicKeyHex(secretKey) !== ownerHex(this.config)) continue;
        }
      }
      if (link) this.links.remove(link.zellousId);
      this.copies.delete(discordId);
      this.deletes += 1;
      removed += 1;
      const signer = publicKeyHex(secretKey);
      const batch = bySigner.get(signer) ?? { secretKey, targets: [] };
      batch.targets.push(link ? link.zellousId : (copy as Copy).zellousId);
      bySigner.set(signer, batch);
    }
    for (const batch of bySigner.values()) this.sendDeletions(batch.secretKey, batch.targets);
    return removed;
  }

  threadRemoved(threadId: string): number {
    this.removedThreads.add(threadId);
    if (this.removedThreads.size > RETRACTED_CAP) this.removedThreads.delete(this.removedThreads.values().next().value as string);
    const removed = this.discordRemoved([...new Set([...this.copies.inPlace(threadId), ...this.links.fromDiscordIn(threadId)])]);
    if (removed > 0) this.threadRemovals.push({ at: Date.now(), count: removed });
    return removed;
  }

  isRemoved(discordId: string, threadId: string): boolean {
    return this.retracted.has(discordId) || this.removedThreads.has(threadId);
  }

  copied(copy: Copy): void {
    this.copies.add(copy);
    if (this.isRemoved(copy.discordId, copy.place)) this.discordRemoved([copy.discordId]);
  }

  reactionsCleared(discordId: string, emoji: { name: string; id: string | null } | null): number {
    const label = emoji ? (emoji.id ? emoji.name + ":" + emoji.id : emoji.name) : null;
    const items = this.links.findReactions((item) => item.origin === "discord" && item.discordId === discordId && (label === null || item.emoji === label));
    const byUser = new Map<string, string[]>();
    for (const item of items) {
      if (!item.discordUserId) continue;
      this.links.removeReaction(item.eventId);
      byUser.set(item.discordUserId, [...(byUser.get(item.discordUserId) ?? []), item.eventId]);
    }
    for (const [userId, targets] of byUser) this.sendDeletions(this.keyFor(userId), targets);
    return items.length;
  }

  private sendDeletions(secretKey: Uint8Array, targets: string[]): void {
    for (let start = 0; start < targets.length; start += DELETION_TARGETS) this.send(this.deletion(secretKey, targets.slice(start, start + DELETION_TARGETS)));
  }

  async reaction(reaction: DiscordReaction): Promise<void> {
    const link = this.links.byDiscord(reaction.discordId);
    if (!link) return;
    const mapped = reactionForZellous(reaction.emoji);
    if (!mapped) return;
    const secretKey = this.keyFor(reaction.userId);
    const emoji = reaction.emoji.id ? reaction.emoji.name + ":" + reaction.emoji.id : reaction.emoji.name;
    const previous = this.links.findReactions((item) => item.origin === "discord" && item.discordUserId === reaction.userId && item.discordId === reaction.discordId && item.emoji === emoji);
    if (reaction.removed) {
      for (const item of previous) { this.links.removeReaction(item.eventId); this.send(this.deletion(secretKey, item.eventId)); }
      return;
    }
    if (previous.length > 0) return;
    if (this.authors?.unadmitted(publicKeyHex(secretKey))) await this.authors.prepare(publicKeyHex(secretKey));
    if (this.authors?.refused(publicKeyHex(secretKey), link.channelId, "reaction")) return;
    const signed = finalizeEvent({ kind: 7, created_at: Math.floor(Date.now() / 1000), tags: [["e", link.zellousId], ["k", "42"], ["p", link.authorPubkey], ["t", BRIDGE_TAG], ...mapped.tags], content: mapped.content }, secretKey);
    this.links.addReaction({ eventId: signed.id, zellousId: link.zellousId, discordId: reaction.discordId, channelId: link.channelId, emoji, origin: "discord", pubkey: signed.pubkey, discordUserId: reaction.userId });
    if (reaction.name) this.publishProfile(reaction.userId, reaction.name, reaction.avatarUrl);
    this.reactionsSent += 1;
    this.send(signed);
  }

  markFailed(zellousId: string, authorPubkey: string, channelId = "", operation = "message.create"): void {
    this.send(finalizeEvent({ kind: 7, created_at: Math.floor(Date.now() / 1000), tags: [["e", zellousId], ["k", "42"], ["p", authorPubkey], ["t", BRIDGE_TAG]], content: FAILURE_MARK }, bridgeSecretKey(this.config)));
    if (!channelId || !this.failureLimit.claim(channelId + ":" + authorPubkey)) return;
    const key = this.keyFor(NOTICE_AUTHOR);
    this.publishProfile(NOTICE_AUTHOR, "Discord notices", null);
    const notice = bridgedMessageEvent(key, channelRoot(this.serverId, channelId), failureText("zellous", operation), "Discord notices", null, [["e", zellousId, "", "reply"], ["p", authorPubkey]], Math.floor(Date.now() / 1000));
    void (async () => { await this.authors?.prepare(notice.pubkey); this.send(await this.worked(notice, key, channelId)); })().catch((error: unknown) => this.logger.warn("zellous failure notice not sent", { message: error instanceof Error ? error.message : String(error) }));
  }

  staff: Pick<StaffDeletions, "deletion"> | null = null;

  authors: Pick<DiscordAuthors, "refused" | "prepare" | "unadmitted" | "work"> | null = null;
  private readonly heldBack = new Set<string>();

  private worked(signed: Event, secretKey: Uint8Array, channelId: string): Promise<Event> {
    return withWork(signed, secretKey, this.authors?.work(signed.pubkey, channelId) ?? 0);
  }

  private holdBack(discordId: string): void {
    this.heldBack.add(discordId);
    if (this.heldBack.size > 5000) this.heldBack.delete(this.heldBack.values().next().value as string);
  }

  watch(handlers: ZellousSideHandlers): () => void {
    const subId = "zdb-side-" + this.serverId;
    const since = Math.floor(Date.now() / 1000) - SIDE_REPLAY_S;
    let watched = "";
    let timer: NodeJS.Timeout | null = null;
    const observe = (event: Event) => {
      if (this.echo.isZellous(event.id) || event.tags.some((tag) => tag[0] === "t" && tag[1] === BRIDGE_TAG) || !verifyEvent({ ...event })) return;
      if (event.kind === 5 && event.content === EDIT_RETIRE) return;
      const targets = event.tags.filter((tag) => tag[0] === "e" && tag[1]).map((tag) => tag[1]);
      if (event.kind === 7) {
        const link = this.links.byZellous(targets[targets.length - 1] ?? "");
        if (link) handlers.reaction({ eventId: event.id, zellousId: link.zellousId, discordId: link.discordIds[0], channelId: link.channelId, content: event.content, tags: event.tags, pubkey: event.pubkey, removed: false }, event.created_at);
        return;
      }
      for (const target of targets) {
        const link = this.links.byZellous(target);
        if (link && link.origin === "zellous") {
          if (event.pubkey === link.authorPubkey || event.pubkey === ownerHex(this.config)) handlers.deletion(link, event.id, event.created_at);
          else if (event.kind === 5) this.staff?.deletion(event.id + ":" + link.zellousId, event.pubkey, link.channelId, link.authorPubkey, () => { handlers.deletion(link, event.id, event.created_at); });
        }
        const reaction = this.links.reaction(target);
        if (reaction && reaction.origin === "zellous" && reaction.pubkey === event.pubkey) handlers.reaction({ eventId: reaction.eventId, zellousId: reaction.zellousId, discordId: reaction.discordId, channelId: reaction.channelId, content: reaction.emoji, tags: [], pubkey: reaction.pubkey, removed: true }, event.created_at);
      }
    };
    const subscribe = () => {
      timer = null;
      const ids = this.links.trackedIds(WATCH_LIMIT);
      const key = ids.join();
      if (key === watched) return;
      watched = key;
      this.watchPool.unsubscribe?.(subId);
      if (ids.length === 0) return;
      this.watchPool.subscribe(subId, [{ kinds: [5, 7], "#e": ids, since }], (event: Event) => {
        try { observe(event); } catch (error) { this.logger.warn("zellous reaction or deletion handling failed", { message: error instanceof Error ? error.message : String(error) }); }
      });
    };
    const stop = this.links.onChange(() => { timer ??= setTimeout(subscribe, WATCH_DEBOUNCE_MS); });
    subscribe();
    return () => { stop(); if (timer) clearTimeout(timer); this.watchPool.unsubscribe?.(subId); };
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    const counts = this.links.counts();
    const since = Date.now() - HOUR_MS;
    this.threadRemovals = this.threadRemovals.filter((item) => item.at >= since);
    return [
      { name: "bridge.removal_index_size", value: this.copies.size(), kind: "gauge" },
      { name: "bridge.thread_removal_copies_last_hour", value: this.threadRemovals.reduce((sum, item) => sum + item.count, 0), kind: "gauge" },
      { name: "bridge.custom_statuses_to_zellous", value: this.statusesSent, kind: "counter" },
      { name: "bridge.edits", value: this.edits, kind: "counter" },
      { name: "bridge.deletes", value: this.deletes, kind: "counter" },
      { name: "bridge.reactions_to_zellous", value: this.reactionsSent, kind: "counter" },
      { name: "bridge.message_links", value: counts.messages, kind: "gauge" },
      { name: "bridge.reaction_links", value: counts.reactions, kind: "gauge" }
    ];
  }
}
