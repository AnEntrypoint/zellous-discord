import { tmpdir } from "node:os";
import { discordRequestWithToken } from "../discord-rest.js";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nip19, type Event } from "nostr-tools";
import { finalizeEvent } from "nostr-tools/pure";
import type { Config } from "../config.js";
import { deriveSecretKey, discordIdentityKey, loadOrCreateSeed, publicKeyHex } from "../identity.js";
import type { MappingStore } from "../mapping.js";
import { channelHash } from "../nostr.js";
import type { RoomRecord } from "../types.js";

export const ATTRIBUTION_PREFIX = "zdb-user:";
export const BRIDGE_TAG = "zdb-bridge";
export const UNKNOWN_ROOT_MARKER = "zdb-unknown-root";

export function channelRoot(serverId: string, discordId: string): string {
  return channelHash(serverId, "room-" + discordId);
}

export function discordChannelId(roomId: string, room?: { discordId?: string | null } | null, mappedRoom?: { discordId?: string | null } | null): string {
  for (const candidate of [room?.discordId, mappedRoom?.discordId]) {
    const value = String(candidate ?? "");
    if (/^[0-9]{17,20}$/.test(value)) return value;
  }
  return String(roomId ?? "").replace("room-", "");
}

export function rootChannelMap(serverId: string, mapping: MappingStore): Map<string, string> {
  const result = new Map<string, string>();
  for (const room of mapping.allRooms()) {
    if (!room.discordId) continue;
    const discordId = String(room.discordId);
    const canonical = "room-" + discordId;
    const candidates = [canonical, discordId];
    if (room.roomId === canonical || room.roomId === discordId || room.roomId === "zellous-" + discordId) candidates.push(room.roomId);
    if (room.zellousId === canonical || room.zellousId === "zellous-" + discordId) candidates.push(room.zellousId);
    for (const candidate of candidates) result.set(channelHash(serverId, candidate), discordId);
  }
  return result;
}

export function attributionTag(username: string): string[] {
  return ["t", ATTRIBUTION_PREFIX + encodeURIComponent(username)];
}

export function identityTags(name: string, avatarUrl: string | null = null): string[][] {
  const tags: string[][] = [["zdb-name", name.slice(0, 64)]];
  if (avatarUrl && avatarUrl.startsWith("https://")) tags.push(["zdb-avatar", avatarUrl]);
  return tags;
}

export function bridgedMessageEvent(secretKey: Uint8Array, root: string, content: string, name: string, avatarUrl: string | null, extraTags: string[][] = [], createdAt: number = Math.floor(Date.now() / 1000)): Event {
  const tags: string[][] = [["e", root, "", "root"], ["t", BRIDGE_TAG], attributionTag(name), ...identityTags(name, avatarUrl), ...extraTags];
  return finalizeEvent({ kind: 42, created_at: createdAt, tags, content }, secretKey);
}

export const EDIT_RETIRE = "replaced by an edit";

export function editTarget(tags: string[][], createdAt: number): { rootId: string; originalAt: number } | null {
  const tag = tags.find((item) => item[0] === "edit" && /^[0-9a-f]{64}$/.test(item[1] ?? ""));
  const originalAt = Number(tag?.[2] ?? 0);
  return tag && originalAt > 0 && originalAt <= createdAt ? { rootId: tag[1], originalAt } : null;
}

export function parseAttribution(tags: string[][]): string | null {
  const found = tags.filter(function(tag) { return tag[0] === "t" && typeof tag[1] === "string" && tag[1].startsWith(ATTRIBUTION_PREFIX); }).map(function(tag) { return decodeURIComponent(tag[1].slice(ATTRIBUTION_PREFIX.length)); });
  const unique = [...new Set(found)];
  return unique.length === 1 ? unique[0] : null;
}

export function liveClientAuthor(pubkey: string): string {
  if (!/^[0-9a-f]{64}$/.test(pubkey)) return "";
  const npub = nip19.npubEncode(pubkey);
  return npub.slice(0, 8) + "..." + npub.slice(-4);
}

export interface ZellousMessageTarget {
  root: string;
  discordId: string;
  username: string;
  live: boolean;
}

export function resolveZellousMessage(tags: string[][], roots: Map<string, string>, pubkey: string): ZellousMessageTarget | null {
  const rootTag = tags.find(function(tag) { return tag[0] === "e" && (tag[3] === "root" || !tag[3]); }) ?? tags.find(function(tag) { return tag[0] === "e"; });
  const root = rootTag?.[1] ?? "";
  const discordId = root ? roots.get(root) : undefined;
  const attributionTags = tags.filter(function(tag) { return tag[0] === "t" && typeof tag[1] === "string" && tag[1].startsWith(ATTRIBUTION_PREFIX); });
  const attributed = parseAttribution(tags);
  const username = attributed ?? (attributionTags.length === 0 ? liveClientAuthor(pubkey) : null);
  if (!root || !discordId || !username || username === "bridge") return null;
  return { root, discordId, username, live: attributed === null };
}

export function visibleDiscordContent(username: string, content: string): string {
  const prefix = "[" + username + "] ";
  return content.startsWith(prefix) ? content : prefix + content;
}

export function stripDiscordAttribution(content: string): string {
  return content.replace(/^\[[^\]]+\] /, "");
}

export function discordMessageKey(config: Config, userId: string): Uint8Array {
  return deriveSecretKey(loadOrCreateSeed(config.bridgeStateDir), discordIdentityKey(userId));
}

export function discordMessagePubkey(config: Config, userId: string): string {
  return publicKeyHex(discordMessageKey(config, userId));
}

export const BRIDGED_ABOUT = "Discord member, shown here through the bridge. Direct messages to this profile are not delivered: write in a bridged channel.";

export function discordProfileEvent(secretKey: Uint8Array, username: string, avatarUrl: string | null = null): Event {
  const body: Record<string, string> = { name: username, display_name: username, about: BRIDGED_ABOUT };
  if (avatarUrl && avatarUrl.startsWith("https://")) body.picture = avatarUrl;
  return finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify(body) }, secretKey);
}

async function liveGuild(config: Config): Promise<{ name: string; icon: string }> {
  const body = await discordRequestWithToken(config.discordToken.reveal(), "GET", "/guilds/" + config.discordGuildId) as { name?: string; icon?: string | null };
  const name = String(body.name ?? "");
  const icon = String(body.icon ?? "");
  if (!name) throw new Error("Discord guild name missing");
  if (!icon) throw new Error("Discord guild icon missing");
  return { name, icon };
}

export async function liveGuildName(config: Config): Promise<string> {
  const guild = await liveGuild(config);
  return guild.name;
}

export function discordGuildIconUrl(config: Config, icon: string): string {
  return "https://cdn.discordapp.com/icons/" + config.discordGuildId + "/" + icon + ".png";
}

export async function liveGuildIconUrl(config: Config): Promise<string> {
  const guild = await liveGuild(config);
  return discordGuildIconUrl(config, guild.icon);
}

function storagePath(config: Config): string {
  return join(config.bridgeStateDir, "wireweave-storage.json");
}

function readStorage(config: Config): Record<string, string> {
  const path = storagePath(config);
  if (!existsSync(path)) return {};
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>; } catch { return {}; }
}

function cachedServers(config: Config): Array<Record<string, unknown>> {
  const raw = readStorage(config).zn_servers;
  if (!raw) return [];
  try { return JSON.parse(raw) as Array<Record<string, unknown>>; } catch { return []; }
}

export function cachedServerName(config: Config, serverId: string): string | null {
  const found = cachedServers(config).find(function(server) { return server.id === serverId; });
  return found ? String(found.name ?? "") : null;
}

export function cachedServerIcon(config: Config, serverId: string): string | null {
  const found = cachedServers(config).find(function(server) { return server.id === serverId; });
  return found ? String(found.icon ?? "") : null;
}

export function refreshCachedServerName(config: Config, serverId: string, name: string, icon: string): void {
  const values = readStorage(config);
  const servers = cachedServers(config);
  const existing = servers.find(function(server) { return server.id === serverId; });
  if (existing) {
    existing.name = name;
    existing.icon = icon;
  } else {
    servers.push({ id: serverId, name, icon, iconColor: "#5865F2" });
  }
  values.zn_servers = JSON.stringify(servers);
  writeFileSync(storagePath(config), JSON.stringify(values), { mode: 0o600 });
}

export function sourceEvidencePath(): string {
  const scratch = process.env.HYPERAGENT_SCRATCH || (existsSync("/config/workspace/tmp") ? "/config/workspace/tmp" : tmpdir());
  return join(scratch, "zellous-discord", "source-evidence.json");
}

export function snapshotChannelIds(rooms: RoomRecord[]): string[] {
  return rooms.filter(function(room) { return room.discordId; }).map(function(room) { return String(room.discordId); }).sort();
}
