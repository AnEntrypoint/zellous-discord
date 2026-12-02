import assert from "node:assert/strict";
import test from "node:test";
import { zellousThreadRoots } from "../../src/live/zellous-threads.js";
import { channelHash } from "../../src/nostr.js";

const server = "a".repeat(64) + ":discord-1";
const parent = "805320534370943016";

test("a Zellous thread under a bridged text channel is read from its own root", () => {
  const roots = zellousThreadRoots(server, [
    { id: "th-0123456789abcdef-abcd", name: "plans @everyone", parentChannelId: "room-" + parent },
    { id: "own-thread", name: "owners", parentChannelId: parent },
    { id: "room-" + "9".repeat(18), name: "a discord room", parentChannelId: "room-" + parent },
    { id: "th-unbridged-parent", name: "x", parentChannelId: "room-" + "1".repeat(18) },
    { id: "already-bridged", name: "x", parentChannelId: "room-" + parent },
    { id: "plain", name: "general" }
  ], (id) => id === parent, (id) => id === "already-bridged");
  assert.deepEqual([...roots.values()].map((thread) => thread.threadId), ["th-0123456789abcdef-abcd", "own-thread"]);
  assert.deepEqual(roots.get(channelHash(server, "th-0123456789abcdef-abcd")), { threadId: "th-0123456789abcdef-abcd", parentDiscordId: parent, name: "plans everyone" });
});
