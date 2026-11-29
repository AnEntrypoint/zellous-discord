import type { Event } from "nostr-tools";
import { finalizeEvent } from "nostr-tools/pure";
import { attributionTag, BRIDGE_TAG, channelRoot, identityTags } from "../live/source.js";

export const FORUM_TAG_PREFIX = "zellous-forum:";
export const DISCORD_EPOCH_MS = 1420070400000;

export function snowflakeMs(id: string): number {
  return Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS;
}

export function forumAddress(serverId: string, discordForumId: string): string {
  return FORUM_TAG_PREFIX + serverId + ":room-" + discordForumId;
}

export function buildForumPost(secretKey: Uint8Array, serverId: string, discordForumId: string, title: string, content: string, username: string, createdAtSec: number, avatarUrl: string | null = null): Event {
  const tags = [["e", channelRoot(serverId, discordForumId), "", "root"], ["a", forumAddress(serverId, discordForumId)], ["t", "zellous"], ["title", title.trim() || "(untitled)"], ["t", BRIDGE_TAG], attributionTag(username), ...identityTags(username, avatarUrl)];
  return finalizeEvent({ kind: 11, created_at: createdAtSec, tags, content: content.trim() }, secretKey);
}

export function buildForumReply(secretKey: Uint8Array, postId: string, postAuthorPubkey: string, content: string, username: string, createdAtSec: number, avatarUrl: string | null = null): Event {
  const tags = [["E", postId], ["K", "11"], ["P", postAuthorPubkey], ["e", postId], ["k", "11"], ["t", BRIDGE_TAG], attributionTag(username), ...identityTags(username, avatarUrl)];
  return finalizeEvent({ kind: 1111, created_at: createdAtSec, tags, content: content.trim() }, secretKey);
}

export function isBridgeEvent(event: { tags?: string[][] }): boolean {
  return (event.tags ?? []).some((tag) => tag[0] === "t" && tag[1] === BRIDGE_TAG);
}

export function threadName(title: string): string {
  const clean = title.replace(/\s+/g, " ").trim() || "untitled";
  return clean.length > 100 ? clean.slice(0, 97) + "..." : clean;
}

export function forumRoots(serverId: string, discordForumIds: string[]): Map<string, string> {
  return new Map(discordForumIds.map((id) => [channelRoot(serverId, id), id]));
}

export function postRootOf(event: { tags?: string[][] }): string {
  const tag = (event.tags ?? []).find((item) => item[0] === "e" && (item[3] === "root" || !item[3]));
  return String(tag?.[1] ?? "");
}

export function replyTargetOf(event: { tags?: string[][] }): string {
  const tags = event.tags ?? [];
  return String((tags.find((item) => item[0] === "E") ?? tags.find((item) => item[0] === "e"))?.[1] ?? "");
}
