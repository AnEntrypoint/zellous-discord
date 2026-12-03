import { channelHash } from "../nostr.js";
import { markedRestricted } from "./carry.js";

export interface ThreadCandidate {
  id?: string;
  name?: string;
  parentChannelId?: string | null;
  restricted?: unknown;
}

export interface ZellousThread {
  threadId: string;
  parentDiscordId: string;
  name: string;
}

export function zellousThreadRoots(serverId: string, channels: ThreadCandidate[], textParent: (discordId: string) => boolean, bridged: (zellousId: string) => boolean): Map<string, ZellousThread> {
  const roots = new Map<string, ZellousThread>();
  for (const channel of channels) {
    const threadId = String(channel.id ?? "");
    const parentDiscordId = /^(?:room-)?(\d{17,20})$/.exec(String(channel.parentChannelId ?? ""))?.[1] ?? "";
    if (!threadId || markedRestricted(channel) || /^(?:room-|zellous-)?\d{17,20}$/.test(threadId) || !parentDiscordId || bridged(threadId) || !textParent(parentDiscordId)) continue;
    const name = String(channel.name ?? "").replace(/[\u0000-\u001f\u007f*_`~|<>@\[\]\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "thread";
    roots.set(channelHash(serverId, threadId), { threadId, parentDiscordId, name });
  }
  return roots;
}
