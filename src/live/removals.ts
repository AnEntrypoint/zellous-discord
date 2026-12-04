import { Events } from "discord.js";
import { createCanonicalEvent } from "../canonical.js";
import type { ActorRef, CanonicalEvent, Operation } from "../types.js";
import { stableDiscordVersion } from "../mappers.js";

export interface BulkRemoval {
  channelId: string;
  ids: string[];
}

export interface ReactionClear {
  discordId: string;
  emoji: { name: string; id: string | null } | null;
}

export interface RemovalSource {
  on(event: string, listener: (...args: never[]) => unknown): unknown;
}

const SNOWFLAKE = /^[0-9]{17,20}$/;
const actor: ActorRef = { source: "discord", sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null };

function removalEvent(sourceId: string, operation: Operation, version: number, payload: Record<string, unknown>): CanonicalEvent {
  return createCanonicalEvent({ schemaVersion: 1, source: "discord", sourceId, operation, version, occurredAt: Date.now(), actor, room: null, payload, suppressionKey: null, tracing: ["discord"] });
}

export function bulkRemovalEvent(channelId: string, ids: string[]): CanonicalEvent | null {
  const removed = ids.filter((id) => SNOWFLAKE.test(id)).sort();
  if (removed.length === 0) return null;
  const bulk: BulkRemoval = { channelId, ids: removed };
  return removalEvent("bulk:" + removed[0] + ":" + removed[removed.length - 1] + ":" + String(removed.length), "message.delete", stableDiscordVersion(removed[0]), { bulk });
}

export function reactionClearEvent(discordId: string, emoji: ReactionClear["emoji"]): CanonicalEvent {
  const cleared: ReactionClear = { discordId, emoji };
  return removalEvent("clear:" + discordId + ":" + (emoji ? emoji.id ?? emoji.name : "*"), "message.reaction", Date.now(), { cleared });
}

interface Placed {
  id: string;
  guildId?: string | null;
}

interface ClearedEmoji {
  message: Placed;
  emoji: { name?: string | null; id?: string | null };
}

export function watchRemovals(client: RemovalSource, guildId: string, publish: (event: CanonicalEvent) => Promise<void>): void {
  client.on(Events.MessageBulkDelete, async (messages: { keys(): Iterable<string> }, channel: Placed) => {
    if (channel.guildId !== guildId) return;
    const event = bulkRemovalEvent(channel.id, [...messages.keys()]);
    if (event) await publish(event);
  });
  client.on(Events.MessageReactionRemoveAll, async (message: Placed) => {
    if (message.guildId === guildId) await publish(reactionClearEvent(message.id, null));
  });
  client.on(Events.MessageReactionRemoveEmoji, async (reaction: ClearedEmoji) => {
    if (reaction.message.guildId === guildId) await publish(reactionClearEvent(reaction.message.id, { name: String(reaction.emoji.name ?? ""), id: reaction.emoji.id ?? null }));
  });
}
