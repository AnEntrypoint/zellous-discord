import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Source } from "../types.js";

export interface MessageLink {
  zellousId: string;
  discordIds: string[];
  channelId: string;
  origin: Source;
  authorPubkey: string;
  discordUserId: string | null;
  name: string;
  text: string;
  mark?: string;
  createdAt: number;
  rootId?: string;
  threadId?: string;
  zellousThread?: string;
  editedAt?: number;
}

export interface ReactionLink {
  eventId: string;
  zellousId: string;
  discordId: string;
  channelId: string;
  emoji: string;
  origin: Source;
  pubkey: string;
  discordUserId: string | null;
}

const MESSAGE_CAP = 5000;
const REACTION_CAP = 5000;

export class MessageLinks {
  private readonly messages = new Map<string, MessageLink>();
  private readonly byDiscordId = new Map<string, string>();
  private readonly reactions = new Map<string, ReactionLink>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly path: string | null, private readonly markKey: string | Uint8Array = "message-link", options: { upgrade?: boolean } = {}) {
    if (!path || !existsSync(path)) return;
    const saved = JSON.parse(readFileSync(path, "utf8")) as { messages?: Array<Partial<MessageLink> & Omit<MessageLink, "name" | "text">>; reactions?: ReactionLink[] };
    let held = false;
    for (const link of saved.messages ?? []) {
      if (typeof link.name === "string" || typeof link.text === "string") held = true;
      this.index(this.marked({ ...link, name: link.name ?? "", text: link.text ?? "" }));
    }
    for (const reaction of saved.reactions ?? []) this.reactions.set(reaction.eventId, reaction);
    if (held && options.upgrade !== false) this.persist();
  }

  private markOf(text: string): string {
    return createHmac("sha256", this.markKey).update(text).digest("hex").slice(0, 32);
  }

  private marked(link: MessageLink): MessageLink {
    return link.text ? { ...link, mark: this.markOf(link.text) } : link;
  }

  sameText(link: MessageLink, text: string): boolean {
    return link.mark !== undefined ? link.mark === this.markOf(text) : link.text === text;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private index(link: MessageLink): void {
    this.messages.set(link.zellousId, link);
    for (const id of link.discordIds) this.byDiscordId.set(id, link.zellousId);
  }

  private unindex(zellousId: string): void {
    const link = this.messages.get(zellousId);
    if (!link) return;
    this.messages.delete(zellousId);
    for (const id of link.discordIds) if (this.byDiscordId.get(id) === zellousId) this.byDiscordId.delete(id);
  }

  private persist(): void {
    for (const listener of this.listeners) listener();
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = this.path + ".tmp";
    const stored = [...this.messages.values()].map((link) => ({ ...link, name: undefined, text: undefined }));
    writeFileSync(temporary, JSON.stringify({ messages: stored, reactions: [...this.reactions.values()] }), { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  add(link: MessageLink): void {
    if (!link.zellousId || link.discordIds.length === 0) return;
    this.unindex(link.zellousId);
    this.index(this.marked(link));
    while (this.messages.size > MESSAGE_CAP) this.unindex(this.messages.keys().next().value as string);
    this.persist();
  }

  fromDiscordIn(place: string): string[] {
    return [...this.messages.values()].filter((link) => link.origin === "discord" && (link.threadId ?? link.channelId) === place && link.discordIds[0]).map((link) => link.discordIds[0]);
  }

  byZellous(zellousId: string): MessageLink | null {
    return this.messages.get(zellousId) ?? null;
  }

  authored(discordUserId: string): boolean {
    for (const link of this.messages.values()) if (link.discordUserId === discordUserId) return true;
    return false;
  }

  byRoot(rootId: string): MessageLink | null {
    return this.messages.get(rootId) ?? [...this.messages.values()].find((link) => link.rootId === rootId) ?? null;
  }

  byDiscord(discordId: string): MessageLink | null {
    const zellousId = this.byDiscordId.get(discordId);
    return zellousId ? this.messages.get(zellousId) ?? null : null;
  }

  replace(oldZellousId: string, next: MessageLink): void {
    this.unindex(oldZellousId);
    this.add(next);
  }

  remove(zellousId: string): void {
    if (!this.messages.has(zellousId)) return;
    this.unindex(zellousId);
    this.persist();
  }

  trackedIds(limit: number): string[] {
    const reactionIds = [...this.reactions.values()].filter((reaction) => reaction.origin === "zellous").map((reaction) => reaction.eventId);
    return [...this.messages.keys(), ...reactionIds].slice(-limit);
  }

  addReaction(reaction: ReactionLink): void {
    this.reactions.set(reaction.eventId, reaction);
    while (this.reactions.size > REACTION_CAP) this.reactions.delete(this.reactions.keys().next().value as string);
    this.persist();
  }

  reaction(eventId: string): ReactionLink | null {
    return this.reactions.get(eventId) ?? null;
  }

  findReactions(match: (reaction: ReactionLink) => boolean): ReactionLink[] {
    return [...this.reactions.values()].filter(match);
  }

  removeReaction(eventId: string): void {
    if (this.reactions.delete(eventId)) this.persist();
  }

  counts(): { messages: number; reactions: number } {
    return { messages: this.messages.size, reactions: this.reactions.size };
  }
}
