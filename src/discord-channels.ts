import { discordRequestWithToken } from "./discord-rest.js";

export const CHANNEL_LIST_SHARE_MS = 20000;

let held: { key: string; at: number; read: Promise<unknown> } | null = null;

export function forgetGuildChannels(): void {
  held = null;
}

export function guildChannels<T>(token: string, guildId: string, now: number = Date.now()): Promise<T[]> {
  const key = guildId + ":" + token.slice(-6);
  if (held && held.key === key && now - held.at < CHANNEL_LIST_SHARE_MS) return held.read as Promise<T[]>;
  const entry = { key, at: now, read: discordRequestWithToken(token, "GET", "/guilds/" + guildId + "/channels") };
  held = entry;
  entry.read.catch(() => { if (held === entry) held = null; });
  return entry.read as Promise<T[]>;
}
