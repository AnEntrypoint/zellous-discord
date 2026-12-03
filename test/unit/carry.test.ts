import test from "node:test";
import assert from "node:assert/strict";
import { CarryGate, everyoneSees, publicList, type ListedChannel } from "../../src/live/carry.js";
import { withinCarriedChannels } from "../../src/sync/engine.js";
import { zellousThreadRoots } from "../../src/live/zellous-threads.js";
import type { CanonicalEvent } from "../../src/types.js";

const GUILD = "100000000000000000";
const OPEN = "200000000000000001";
const HIDDEN = "200000000000000002";
const MARKED = "200000000000000003";
const UNLISTED = "200000000000000004";
const VIEW = "1024";

function gate(list: ListedChannel[], visible: Map<string, boolean> | Error) {
  return new CarryGate({ list: () => list, discord: async () => { if (visible instanceof Error) throw visible; return visible; } });
}

const listed: ListedChannel[] = [{ id: "room-" + OPEN }, { id: "room-" + HIDDEN }, { id: "room-" + MARKED, restricted: true }, { id: "rules" }];
const visible = new Map([[OPEN, true], [HIDDEN, false], [MARKED, true], [UNLISTED, true]]);

test("only a channel that everyone sees and the owner lists unmarked is carried", async () => {
  const carry = gate(listed, visible);
  await carry.refresh();
  assert.equal(carry.reason(OPEN), "carried");
  assert.equal(carry.reason(HIDDEN), "hidden-on-discord");
  assert.equal(carry.reason(MARKED), "marked-restricted");
  assert.equal(carry.reason(UNLISTED), "not-listed");
  assert.equal(carry.reason("200000000000000009"), "unknown");
  assert.deepEqual(carry.notCarried().map((item) => item.id), [HIDDEN, MARKED, UNLISTED]);
});

test("nothing is carried while either source is unknown", async () => {
  const unread = gate(listed, new Error("503"));
  assert.equal(await unread.refresh(), false);
  assert.equal(unread.carries(OPEN), false);
  assert.equal(unread.refreshFailures, 1);
  const unlisted = gate([{ id: "general" }], visible);
  await unlisted.refresh();
  assert.equal(unlisted.known(), false);
  assert.equal(unlisted.carries(OPEN), false);
});

test("any restricted value other than false closes the channel", async () => {
  for (const value of [true, 1, "yes", {}]) {
    const carry = gate([{ id: "room-" + OPEN, restricted: value }], visible);
    await carry.refresh();
    assert.equal(carry.carries(OPEN), false);
  }
  const open = gate([{ id: "room-" + OPEN, restricted: false }], visible);
  await open.refresh();
  assert.equal(open.carries(OPEN), true);
});

test("everyone visibility follows the guild permission and the channel overwrite", () => {
  const deny = { id: GUILD, type: 0, allow: "0", deny: VIEW };
  const allow = { id: GUILD, type: 0, allow: VIEW, deny: "0" };
  assert.equal(everyoneSees(GUILD, VIEW, { id: OPEN, type: 0 }), true);
  assert.equal(everyoneSees(GUILD, VIEW, { id: OPEN, type: 0, permission_overwrites: [deny] }), false);
  assert.equal(everyoneSees(GUILD, "0", { id: OPEN, type: 0 }), false);
  assert.equal(everyoneSees(GUILD, "0", { id: OPEN, type: 0, permission_overwrites: [allow] }), true);
  assert.equal(everyoneSees(GUILD, VIEW, { id: OPEN, type: 0, permission_overwrites: [{ id: "300000000000000001", type: 0, allow: "0", deny: VIEW }] }), true);
});

test("the published list leaves out every channel and category that everyone cannot view", () => {
  const shut = "400000000000000001";
  const openCategory = "400000000000000002";
  const access = new Map([[OPEN, true], [HIDDEN, false], [MARKED, true], [shut, false], [openCategory, true]]);
  const list = {
    channels: [
      { id: "room-" + OPEN, categoryId: shut, name: "open" },
      { id: "room-" + HIDDEN, categoryId: openCategory, name: "secret", topic: "secret topic" },
      { id: "room-" + MARKED, categoryId: openCategory },
      { id: "room-" + UNLISTED, name: "gone from Discord" },
      { id: "thread-a", parentChannelId: "room-" + HIDDEN, name: "under a hidden channel" },
      { id: "rules" }
    ],
    categories: [{ id: shut, name: "secret category" }, { id: openCategory, name: "open category" }]
  };
  const next = publicList(list, access, [{ id: "room-" + MARKED, restricted: true }, { id: "room-" + HIDDEN, restricted: true }]);
  assert.deepEqual(next.channels, [{ id: "room-" + OPEN, categoryId: null, name: "open" }, { id: "room-" + MARKED, categoryId: openCategory, restricted: true }, { id: "rules" }]);
  assert.deepEqual(next.categories, [{ id: openCategory, name: "open category" }]);
  assert.ok(!JSON.stringify(next).includes("secret"));
});

test("a listed channel that everyone cannot view is reported", async () => {
  const carry = gate(listed, visible);
  await carry.refresh();
  assert.deepEqual(carry.listedHidden(), [HIDDEN]);
  const clean = gate(listed.filter((entry) => entry.id !== "room-" + HIDDEN), visible);
  await clean.refresh();
  assert.deepEqual(clean.listedHidden(), []);
  assert.equal(clean.reason(HIDDEN), "hidden-on-discord");
});

test("a join into a channel that is not carried reaches voice as a leave", () => {
  const join = { operation: "voice.join", payload: { voice: { userId: "u", channelId: HIDDEN } } } as unknown as CanonicalEvent;
  const turned = withinCarriedChannels(join, { carries: (id) => id === OPEN });
  assert.equal(turned.operation, "voice.leave");
  assert.deepEqual(turned.payload.voice, { userId: "u", channelId: null });
  assert.equal(withinCarriedChannels(join, { carries: () => true }), join);
});

test("a thread entry marked restricted is not bridged", () => {
  const threads = [{ id: "abc", name: "a", parentChannelId: "room-" + OPEN }, { id: "def", name: "b", parentChannelId: "room-" + OPEN, restricted: true }];
  assert.deepEqual([...zellousThreadRoots("server", threads, () => true, () => false).values()].map((thread) => thread.threadId), ["abc"]);
});

test("a channel under a restricted parent entry is not carried, as the engine reads the list", async () => {
  const carry = gate([{ id: "room-" + MARKED, restricted: true }, { id: "room-" + OPEN, parentChannelId: "room-" + MARKED }, { id: "room-" + UNLISTED }], visible);
  await carry.refresh();
  assert.equal(carry.reason(OPEN), "marked-restricted");
  assert.equal(carry.carries(UNLISTED), true);
});
