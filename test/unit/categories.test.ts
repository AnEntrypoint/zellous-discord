import test from "node:test";
import assert from "node:assert/strict";
import { ownerCategories, ownerChannels } from "../../src/live/discover.js";
import { mapDiscordChannelToRoom, mapZellousChannelToRoom } from "../../src/mappers.js";

const guild = "367741339393327104";

test("a Discord category is published only in the categories list and children link by categoryId", () => {
  const rooms = [
    mapDiscordChannelToRoom({ id: "911992819252625440", name: "Lounge", type: 4, position: 2 }, "server", guild),
    mapDiscordChannelToRoom({ id: "805320534370943016", name: "chat", type: 0, position: 1, parent_id: "911992819252625440" }, "server", guild),
    mapDiscordChannelToRoom({ id: "805320534370943017", name: "voice", type: 2, position: 3, parent_id: "911992819252625440" }, "server", guild),
    mapDiscordChannelToRoom({ id: "805320534370943018", name: "loose", type: 0, position: 4 }, "server", guild)
  ];
  const categories = ownerCategories(rooms);
  const channels = ownerChannels(rooms);
  assert.deepEqual(categories, [{ id: "911992819252625440", name: "Lounge", position: 2 }]);
  assert.equal(channels.filter(function(channel) { return channel.type === "category"; }).length, 0);
  assert.ok(!channels.some(function(channel) { return channel.name === "Lounge"; }));
  const byName = Object.fromEntries(channels.map(function(channel) { return [channel.name, channel]; }));
  assert.equal(byName.chat.categoryId, "911992819252625440");
  assert.equal(byName.voice.categoryId, "911992819252625440");
  assert.equal(byName.chat.parentChannelId, null);
  assert.equal(byName.loose.categoryId, null);
  assert.equal(byName.chat.position, 1);
  for (const channel of channels) if (channel.categoryId) assert.ok(categories.some(function(category) { return category.id === channel.categoryId; }));
});

test("a category linked child maps back to its Discord parent and a generic category does not", () => {
  const linked = mapZellousChannelToRoom({ id: "room-805320534370943016", name: "chat", type: "text", categoryId: "911992819252625440", position: 1 }, "server", guild);
  assert.equal(linked.parentId, "911992819252625440");
  const generic = mapZellousChannelToRoom({ id: "x", name: "general", type: "text", categoryId: "general", position: 0 }, "server", guild);
  assert.equal(generic.parentId, null);
});
