import test from "node:test";
import assert from "node:assert/strict";
import { permissionsIn, sideChatReport, type GuildRole, type SideChatChannel } from "../../src/live/side-chats.js";
import { ChannelListFollow, listRefusal, type ListRead } from "../../src/live/channel-follow.js";

const GUILD = "1";
const bits = (...flags: number[]) => String(flags.reduce((sum, flag) => sum | (1n << BigInt(flag)), 0n));
const roles: GuildRole[] = [{ id: GUILD, permissions: bits(10, 20, 11, 16) }, { id: "bot", permissions: bits(6, 29) }];
const member = { userId: "me", roles: ["bot"] };
const voice = (id: string, overwrites: SideChatChannel["permission_overwrites"] = []): SideChatChannel => ({ id, type: 2, permission_overwrites: overwrites });

test("channel overwrites apply in Discord's order: everyone, roles, then the member", () => {
  const channel = voice("v", [{ id: GUILD, type: 0, allow: "0", deny: bits(20) }, { id: "bot", type: 0, allow: bits(20), deny: "0" }, { id: "me", type: 1, allow: "0", deny: bits(11) }]);
  const held = permissionsIn(GUILD, roles, member, channel);
  assert.ok(held & (1n << 20n));
  assert.equal(held & (1n << 11n), 0n);
  assert.ok(permissionsIn(GUILD, [{ id: GUILD, permissions: bits(3) }], member, channel) & (1n << 11n));
});

test("only carried voice and stage chats are reported, and what each one lacks", () => {
  const channels = [voice("open"), voice("shut", [{ id: GUILD, type: 0, allow: "0", deny: bits(20, 29) }, { id: "bot", type: 0, allow: "0", deny: bits(29) }]), voice("hidden"), { id: "text", type: 0 }];
  const report = sideChatReport(GUILD, [{ id: GUILD, permissions: bits(10, 20, 11, 16, 6, 29) }], member, channels, (id) => id !== "hidden");
  assert.deepEqual([report.voiceChannels, report.carried], [3, 2]);
  assert.deepEqual(report.cannotCarry, [{ channelId: "shut", missing: ["CONNECT"] }]);
  assert.deepEqual(report.reduced, [{ channelId: "shut", missing: ["MANAGE_WEBHOOKS"] }]);
});

const entry = (id: string, name: string = id) => ({ id, name, type: "voice" });
const list = (...ids: string[]) => ({ channels: ids.map((id) => entry(id)), categories: [] });

test("the channel list is republished only when Discord differs from it", async () => {
  let read: ListRead = { generated: list("a"), published: list("a") };
  const published: number[] = [];
  const follow = new ChannelListFollow({ read: async () => read, publish: async (next) => { published.push(next.channels.length); }, log: () => {} });
  await follow.check();
  assert.deepEqual(published, []);
  read = { generated: list("a", "b"), published: list("a") };
  await follow.check();
  read = { generated: { channels: [entry("a", "renamed")], categories: [] }, published: list("a") };
  await follow.check();
  assert.deepEqual(published, [2, 1]);
});

test("a list that would empty or halve what is published is refused", async () => {
  assert.match(String(listRefusal({ generated: list(), published: list("a") })), /no channel/);
  assert.match(String(listRefusal({ generated: list("a"), published: list("a", "b", "c") })), /half/);
  assert.match(String(listRefusal({ generated: list("a"), published: list() })), /first list/);
  assert.equal(listRefusal({ generated: list("a", "b"), published: list("a", "b", "c") }), null);
  const follow = new ChannelListFollow({ read: async () => ({ generated: list(), published: list("a") }), publish: async () => { throw new Error("must not publish"); }, log: () => {} });
  await follow.check();
  assert.deepEqual([follow.publications, follow.failures, follow.refused !== null], [0, 0, true]);
});
