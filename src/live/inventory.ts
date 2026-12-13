import { discordRequestWithToken } from "../discord-rest.js";
import { guildChannels } from "../discord-channels.js";
import type { Config } from "../config.js";
import { discordViewAccess } from "./carry-access.js";
import { listedTopic, readListedState, type ListedState } from "./bridge-list.js";
import { mapDiscordChannelToRoom, mapZellousChannelToRoom, type DiscordChannelLike, type ZellousChannelLike } from "../mappers.js";
import type { RoomRecord } from "../types.js";

export interface InventoryComparison {
  ok: boolean;
  discordCount: number;
  zellousCount: number;
  missingInZellous: string[];
  missingInDiscord: string[];
  mismatches: string[];
}

function sourceId(room: RoomRecord): string {
  const id = room.discordId ?? room.zellousId ?? "";
  return id.startsWith("room-") ? id.slice(5) : id;
}

function roomKey(room: RoomRecord): string {
  return [room.type, room.name, String(room.position), room.parentId ?? "", room.topic ?? "", sourceId(room)].join("|");
}

export function compareInventories(discordRooms: RoomRecord[], zellousRooms: RoomRecord[]): InventoryComparison {
  const rulesPages = zellousRooms.filter((room) => room.type === "page" && room.zellousId === "rules");
  const comparableZellous = zellousRooms.filter((room) => !(room.type === "page" && room.zellousId === "rules") && /^(?:room-)?[0-9]{17,20}$/.test(String(room.zellousId ?? room.discordId ?? "")));
  const discordKeys = new Map(discordRooms.map((room) => [roomKey(room), room]));
  const zellousKeys = new Map(comparableZellous.map((room) => [roomKey(room), room]));
  const missingInZellous = [...discordKeys.keys()].filter((key) => !zellousKeys.has(key));
  const missingInDiscord = [...zellousKeys.keys()].filter((key) => !discordKeys.has(key));
  const mismatches: string[] = [];
  for (const [key, discordRoom] of discordKeys) {
    const zellousRoom = zellousKeys.get(key);
    if (!zellousRoom) continue;
    if (discordRoom.type !== zellousRoom.type || discordRoom.name !== zellousRoom.name || discordRoom.position !== zellousRoom.position) mismatches.push(key);
  }
  const countsMatch = discordRooms.length === comparableZellous.length;
  if (!countsMatch) mismatches.push("room-count:" + String(discordRooms.length) + "!=" + String(comparableZellous.length));
  if (rulesPages.length === 0) mismatches.push("rules-page-missing");
  return { ok: countsMatch && missingInZellous.length === 0 && missingInDiscord.length === 0 && mismatches.length === 0, discordCount: discordRooms.length, zellousCount: zellousRooms.length, missingInZellous, missingInDiscord, mismatches };
}

export async function discordInventory(config: Config, shared = false): Promise<RoomRecord[]> {
  const token = config.discordToken.reveal();
  const channels = shared ? await guildChannels<DiscordChannelLike>(token, config.discordGuildId) : await discordRequestWithToken(token, "GET", "/guilds/" + config.discordGuildId + "/channels") as DiscordChannelLike[];
  return channels.map((channel) => mapDiscordChannelToRoom(channel, config.zellousServerId, config.discordGuildId));
}

function listedRooms(config: Config, serverId: string, state: ListedState): RoomRecord[] {
  if (!state.ownerEvent) return [];
  const categories = state.categories.map((category) => ({ ...category, type: "category" }));
  return [...categories, ...state.channels].map((channel) => mapZellousChannelToRoom(channel as unknown as ZellousChannelLike, serverId, config.discordGuildId));
}

export async function nostrInventory(config: Config, serverId: string): Promise<RoomRecord[]> {
  return listedRooms(config, serverId, await readListedState(config, serverId));
}

export async function liveInventory(config: Config, serverId: string): Promise<InventoryComparison> {
  const view = await discordViewAccess(config);
  const discordRooms = (await discordInventory(config)).filter((room) => !room.discordId || view.get(room.discordId) === true);
  const state = await readListedState(config, serverId);
  const bridged = new Set([...state.bridgedIds].map((id) => id.replace(/^room-/, "")));
  const comparable = discordRooms.map((room) => bridged.has(String(room.discordId)) ? { ...room, topic: listedTopic(room.topic) || null } : room);
  return compareInventories(comparable, listedRooms(config, serverId, state));
}