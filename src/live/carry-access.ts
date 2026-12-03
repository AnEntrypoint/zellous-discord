import type { Config } from "../config.js";
import { discordRequestWithToken } from "../discord-rest.js";
import { parseChannelState } from "../nostr.js";
import { everyoneSees, withRestrictedMarks, type DiscordChannelAccess, type ListedChannel } from "./carry.js";

export async function restrictedMarker(config: Config, previousContent: string | null): Promise<(channels: Array<Record<string, unknown>>) => Array<Record<string, unknown>>> {
  const access = await discordChannelAccess(config);
  const hidden = new Set([...access].filter(([, seen]) => !seen).map(([id]) => id));
  const previous = previousContent ? parseChannelState(previousContent).channels as ListedChannel[] : [];
  return (channels) => withRestrictedMarks(channels, hidden, previous);
}

export async function discordChannelAccess(config: Config): Promise<Map<string, boolean>> {
  const token = config.discordToken.reveal();
  const guild = config.discordGuildId;
  const [channels, roles] = await Promise.all([
    discordRequestWithToken(token, "GET", "/guilds/" + guild + "/channels") as Promise<DiscordChannelAccess[]>,
    discordRequestWithToken(token, "GET", "/guilds/" + guild + "/roles") as Promise<Array<{ id: string; permissions: string }>>
  ]);
  const everyone = roles.find((role) => role.id === guild);
  if (!everyone) throw new Error("the everyone role is missing from the guild role list");
  return new Map(channels.filter((channel) => channel.type !== 4).map((channel) => [channel.id, everyoneSees(guild, everyone.permissions, channel)]));
}
