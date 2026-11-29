import { discordRequestWithToken } from "../dist/discord-rest.js";

export function sleep(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

export function createDiscordRequest(config) {
  return function discordRequest(method, path, body) {
    return discordRequestWithToken(config.discordToken.reveal(), method, path, body);
  };
}
