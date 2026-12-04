import type { Config } from "../config.js";
import { guildChannels } from "../discord-channels.js";
import { discordRequestWithToken } from "../discord-rest.js";
import { parseChannelState } from "../nostr.js";
import { everyoneSees, publicList, type ChannelListState, type DiscordChannelAccess, type ListedChannel } from "./carry.js";

const CATEGORY = 4;

export async function publicListFilter(config: Config, previousContent: string | null): Promise<(list: ChannelListState) => ChannelListState> {
  const access = await discordViewAccess(config);
  const previous = previousContent ? parseChannelState(previousContent) : { channels: [], categories: [] };
  return (list) => publicList(list, access, previous.channels as ListedChannel[], previous.categories as ListedChannel[]);
}

async function guildView(config: Config): Promise<Array<{ id: string; type: number; open: boolean }>> {
  const token = config.discordToken.reveal();
  const guild = config.discordGuildId;
  const [channels, roles] = await Promise.all([
    guildChannels<DiscordChannelAccess>(token, guild),
    discordRequestWithToken(token, "GET", "/guilds/" + guild + "/roles") as Promise<Array<{ id: string; permissions: string }>>
  ]);
  const everyone = roles.find((role) => role.id === guild);
  if (!everyone) throw new Error("the everyone role is missing from the guild role list");
  return channels.map((channel) => ({ id: channel.id, type: channel.type, open: everyoneSees(guild, everyone.permissions, channel) }));
}

export async function discordViewAccess(config: Config): Promise<Map<string, boolean>> {
  return new Map((await guildView(config)).map((channel) => [channel.id, channel.open]));
}

export async function discordChannelAccess(config: Config): Promise<Map<string, boolean>> {
  return new Map((await guildView(config)).filter((channel) => channel.type !== CATEGORY).map((channel) => [channel.id, channel.open]));
}
