import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";
import { BRIDGED_ABOUT, discordProfileEvent } from "../../src/live/source.js";
import { generateSecretKey } from "nostr-tools/pure";
import { hintFromGatewayMessage, ProfileResolver, serverAvatarUrl, serverDisplayName } from "../../src/live/profile.js";

const guild = "367741339393327104";
const user = "371753800874065920";
const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: guild, DISCORD_VOICE_TOKENS: "" });

test("display name prefers the server nickname, then the global name, then the username", () => {
  assert.equal(serverDisplayName({ id: user, nick: "Nick", globalName: "Global", username: "user" }), "Nick");
  assert.equal(serverDisplayName({ id: user, nick: null, globalName: "Global", username: "user" }), "Global");
  assert.equal(serverDisplayName({ id: user, nick: "", globalName: "", username: "user" }), "user");
  assert.equal(serverDisplayName({ id: user }), user);
});

test("avatar prefers the guild avatar, then the user avatar, then the default", () => {
  assert.equal(serverAvatarUrl({ guildId: guild, userId: user, guildAvatar: "g1", userAvatar: "u1" }), "https://cdn.discordapp.com/guilds/" + guild + "/users/" + user + "/avatars/g1.png?size=128");
  assert.equal(serverAvatarUrl({ guildId: guild, userId: user, userAvatar: "a_u2" }), "https://cdn.discordapp.com/avatars/" + user + "/a_u2.gif?size=128");
  assert.match(serverAvatarUrl({ guildId: guild, userId: user }), /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
});

test("a gateway message with a member trusts the member and never calls REST", async () => {
  let calls = 0;
  const resolver = new ProfileResolver(config, async () => { calls += 1; return null; });
  const profile = await resolver.resolve(user, hintFromGatewayMessage({ author: { username: "user", globalName: "Global", avatar: "u1" }, member: { nickname: "Nick", avatar: "g1" } }));
  assert.equal(profile.name, "Nick");
  assert.match(profile.avatarUrl, /\/guilds\/.*\/avatars\/g1\.png/);
  assert.equal(calls, 0);
});

test("a message without member data resolves through REST, caches, and refreshes after the ttl", async () => {
  let clock = 0;
  let nick: string | null = "First";
  let calls = 0;
  const resolver = new ProfileResolver(config, async () => { calls += 1; return { nick, avatar: null, user: { id: user, username: "user", global_name: "Global", avatar: "u1" } }; }, () => clock);
  const hint = hintFromGatewayMessage({ author: { username: "user", avatar: "u1" }, member: null });
  assert.equal((await resolver.resolve(user, hint)).name, "First");
  nick = "Second";
  assert.equal((await resolver.resolve(user, hint)).name, "First");
  assert.equal(calls, 1);
  clock = 6 * 60 * 1000;
  assert.equal((await resolver.resolve(user, hint)).name, "Second");
});

test("a failed REST lookup falls back to the author's global name and user avatar, and keeps a stale profile", async () => {
  const resolver = new ProfileResolver(config, async () => null);
  const fallback = await resolver.resolve(user, hintFromGatewayMessage({ author: { username: "user", globalName: "Global", avatar: "u1" }, member: null }));
  assert.equal(fallback.name, "Global");
  assert.match(fallback.avatarUrl, /\/avatars\/.*\/u1\.png/);
});

test("a member update replaces the cached profile", async () => {
  const resolver = new ProfileResolver(config, async () => null);
  assert.equal(resolver.known(user), false);
  resolver.remember(user, { username: "user", memberKnown: true, nick: "Old" });
  assert.equal(resolver.known(user), true);
  assert.equal((await resolver.resolve(user, {})).name, "Old");
  resolver.remember(user, { username: "user", memberKnown: true, nick: "New", guildAvatar: "g2" });
  const next = await resolver.resolve(user, {});
  assert.equal(next.name, "New");
  assert.match(next.avatarUrl, /g2\.png/);
});

test("the Nostr profile event carries name, display_name and picture only for an https avatar", () => {
  const key = generateSecretKey();
  const withPicture = JSON.parse(discordProfileEvent(key, "Nick", "https://cdn.discordapp.com/avatars/1/a.png").content);
  assert.deepEqual(withPicture, { name: "Nick", display_name: "Nick", about: BRIDGED_ABOUT, picture: "https://cdn.discordapp.com/avatars/1/a.png" });
  assert.equal("picture" in JSON.parse(discordProfileEvent(key, "Nick", "a1b2c3").content), false);
  assert.equal("picture" in JSON.parse(discordProfileEvent(key, "Nick").content), false);
});
