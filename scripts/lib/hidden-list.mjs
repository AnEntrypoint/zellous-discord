import { loadConfigFromEnvFile } from "../../dist/config.js";
import { bridgeStateKey, ownerHex, publicKeyHex, resolveServerId } from "../../dist/identity.js";
import { discordIdOf } from "../../dist/live/carry.js";
import { discordRequestWithToken } from "../../dist/discord-rest.js";
import { discordViewAccess } from "../../dist/live/carry-access.js";
import { dtag } from "../../dist/nostr.js";

export function hiddenSet(access, channels) {
  const ids = new Set([...access].filter(function(entry) { return !entry[1]; }).map(function(entry) { return entry[0]; }));
  const openNames = new Set(channels.filter(function(channel) { return !ids.has(channel.id); }).map(function(channel) { return String(channel.name).toLowerCase(); }));
  const names = new Set(channels.filter(function(channel) { return ids.has(channel.id); }).map(function(channel) { return String(channel.name).toLowerCase(); }).filter(function(name) { return !openNames.has(name); }));
  return { ids, names };
}

export function listedHidden(event, hidden) {
  let state;
  try { state = JSON.parse(event.content); } catch { return []; }
  const found = new Set();
  for (const entry of [...(state.channels ?? []), ...(state.categories ?? [])]) {
    for (const value of [entry.id, entry.parentChannelId, entry.categoryId]) {
      const id = discordIdOf(value);
      if (id && hidden.ids.has(id)) found.add(id);
    }
    if (hidden.names.has(String(entry.name ?? "").toLowerCase())) found.add(discordIdOf(entry.id) ?? "an entry with a hidden channel's name");
  }
  return [...found].sort();
}

export async function listContext() {
  const config = loadConfigFromEnvFile();
  const owner = ownerHex(config);
  const serverId = resolveServerId(config, owner);
  const access = await discordViewAccess(config);
  const channels = await discordRequestWithToken(config.discordToken.reveal(), "GET", "/guilds/" + config.discordGuildId + "/channels");
  const lists = [
    { label: "owner list", author: owner, d: dtag("channels", serverId), quorum: true },
    { label: "bridge list (owner)", author: owner, d: dtag("channels-bridge", serverId), quorum: false },
    { label: "bridge list (bridge key)", author: publicKeyHex(bridgeStateKey(config)), d: dtag("channels-bridge", serverId), quorum: false }
  ];
  return { config, owner, serverId, access, channels, hidden: hiddenSet(access, channels), lists };
}
