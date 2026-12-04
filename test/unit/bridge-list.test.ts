import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";
import { loadConfig } from "../../src/config.js";
import { bridgeStateKey, publicKeyHex, resolveServerId } from "../../src/identity.js";
import { BRIDGE_CONTENT_MAX, listSigner, mergeLists, splitList } from "../../src/live/bridge-list.js";
import { publicList } from "../../src/live/carry.js";
import { buildOwnerBundle } from "../../src/live/discover.js";
import { mapZellousChannelToRoom, type ZellousChannelLike } from "../../src/mappers.js";
import { channelStateContent, dtag, parseChannelState } from "../../src/nostr.js";
import type { RoomRecord } from "../../src/types.js";
import { tempDir } from "../tmp.js";

const id = "1".repeat(18);
const category = "9".repeat(18);

function room(type: RoomRecord["type"], discordId: string): RoomRecord {
  return { roomId: "room-" + discordId, discordId, zellousId: null, serverId: "server", guildId: "367741339393327104", type, parentId: null, position: 2, name: type + "-" + discordId.slice(0, 2), topic: "topic", discordType: 0, categoryId: null, channelHash: "hash", nsfw: false, bitrate: null, userLimit: null, rateLimitPerUser: null, permissionOverwrites: [], archived: false, locked: false, autoArchiveDuration: null, invitable: null, contentVersion: 1, tombstone: false, createdAt: 1, updatedAt: 1, deletedAt: null };
}

test("a bridged entry reads back with its Discord position", () => {
  const split = splitList({ channels: [{ id: "room-" + id, name: "chat", type: "text", categoryId: category, position: 7 }], categories: [{ id: category, name: "cat", position: 3 }] });
  const merged = mergeLists(channelStateContent(split.owner.channels, split.owner.categories), [channelStateContent(split.bridge.channels, split.bridge.categories)]);
  assert.deepEqual([...merged.bridgedIds].sort(), [category, "room-" + id]);
  const read = mapZellousChannelToRoom(merged.channels[0] as unknown as ZellousChannelLike, "server", "367741339393327104");
  assert.equal(read.position, 7);
  assert.equal(read.discordId, id);
  assert.equal(read.categoryId, category);
});

test("a mirrored channel keeps its topic as plain words and its age mark, and an oversized list drops topics only", () => {
  const entry = (digit: number, extra: Record<string, unknown>) => ({ id: "room-" + String(100000000000000000n + BigInt(digit)), name: "c" + String(digit), type: "text", position: digit, ...extra });
  const split = splitList({ channels: [entry(1, { topic: "hello <@123456789012345678>\n  world\u202e", nsfw: true }), entry(2, { topic: "", nsfw: false })], categories: [] });
  assert.deepEqual(split.bridge.channels.map((item) => [(item as { topic?: string }).topic, (item as { nsfw?: boolean }).nsfw]), [["hello world", true], [undefined, undefined]]);
  const merged = mergeLists(null, [channelStateContent(split.bridge.channels, [])]);
  assert.deepEqual([(merged.channels[0] as { topic?: string }).topic, (merged.channels[0] as { nsfw?: boolean }).nsfw], ["hello world", true]);
  const many = splitList({ channels: Array.from({ length: 200 }, (_, index) => entry(index + 10, { topic: "w".repeat(1000), nsfw: true })), categories: [] }).bridge.channels as Array<{ topic?: string; nsfw?: boolean }>;
  assert.equal(many.length, 200);
  assert.ok(many.every((item) => item.topic === undefined && item.nsfw === true));
  assert.ok(Buffer.byteLength(channelStateContent(many, [])) <= BRIDGE_CONTENT_MAX);
});

test("the owner channel list no longer carries mirrored channels", () => {
  const secret = generateSecretKey();
  const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", ZELLOUS_SERVER_OWNER_HEX: publicKeyHex(secret) });
  const events = buildOwnerBundle(config, resolveServerId(config), [room("text", id)], secret, 100, "Guild", "https://cdn.discordapp.com/icons/367741339393327104/icon.png", (list) => list);
  assert.deepEqual(parseChannelState(events[3].content).channels.map((entry) => (entry as { id: string }).id), ["rules"]);
});

test("the owner key signs the bridge list until the bridge key holds the role", () => {
  const dir = tempDir("zdb-list-");
  const secret = generateSecretKey();
  const owner = publicKeyHex(secret);
  const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", ZELLOUS_SERVER_OWNER_HEX: owner, BRIDGE_PRIVATE_KEY_HEX: bytesToHex(secret), BRIDGE_STATE_DIR: dir });
  const serverId = resolveServerId(config);
  assert.equal(listSigner(config, serverId, []).role, "owner");
  const holder = publicKeyHex(bridgeStateKey(config));
  const grant = (roles: string[], at: number) => finalizeEvent({ kind: 30078, created_at: at, tags: [["d", dtag("member", serverId, holder)], ["s", serverId]], content: JSON.stringify({ roles }) }, secret);
  const now = Math.floor(Date.now() / 1000);
  assert.equal(listSigner(config, serverId, [grant(["bridge"], now - 10)]).role, "bridge");
  assert.equal(listSigner(config, serverId, [grant(["bridge"], now - 10), grant([], now - 5)]).role, "owner");
  const keyless = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", ZELLOUS_SERVER_OWNER_HEX: owner, BRIDGE_STATE_DIR: dir });
  assert.throws(() => listSigner(keyless, serverId, []), /no key may publish/);
  rmSync(dir, { recursive: true, force: true });
});

test("a channel the owner made in Zellous stays on the owner list when the bridge republishes it", () => {
  const sealed = { id: "ab".repeat(16), type: "private", name: "private-channel", categoryId: "mine" };
  const before = [sealed, { id: "room-" + "2".repeat(18), name: "gone", type: "text" }, { id: "general", name: "general", type: "text" }, { id: "rules", name: "Rules", type: "page" }];
  const next = publicList({ channels: [{ id: "room-" + id, name: "chat", type: "text" }, { id: "rules", name: "Rules", type: "page" }], categories: [] }, new Map([[id, true]]), before, [{ id: "mine" }]);
  assert.deepEqual(next.channels.map((entry) => entry.id), ["room-" + id, "rules", sealed.id]);
  assert.deepEqual(next.categories, [{ id: "mine" }]);
  assert.deepEqual(splitList(next).owner.channels.map((entry) => entry.id), ["rules", sealed.id]);
});
