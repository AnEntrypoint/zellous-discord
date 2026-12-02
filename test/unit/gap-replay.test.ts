import assert from "node:assert/strict";
import test from "node:test";
import { deleteCandidates, reactionChanges, replayGap } from "../../src/live/gap-replay.js";

test("only messages that should be inside the fetched window can count as deleted", () => {
  assert.deepEqual(deleteCandidates(["5", "20", "30"], ["10", "30"], false), ["20"]);
  assert.deepEqual(deleteCandidates(["5", "20"], ["10"], true), ["5", "20"]);
  assert.deepEqual(deleteCandidates(["5"], [], false), []);
});

test("reactions added and removed during a gap are found", () => {
  assert.deepEqual(reactionChanges([{ userId: "a", emoji: "x" }, { userId: "b", emoji: "y" }], [{ userId: "a", emoji: "x" }, { userId: "c", emoji: "z" }]), { added: [{ userId: "b", emoji: "y" }], removed: [{ userId: "c", emoji: "z" }] });
});

test("a replay crosses edits, confirmed deletes and reaction changes, and nothing for unbridged messages", async () => {
  const done: string[] = [];
  const result = await replayGap(1000, {
    places: async () => ["c", "broken"],
    recent: async (place) => { if (place === "broken") throw new Error("no access"); return [{ id: "10", editedTimestamp: 2000 }, { id: "11", editedTimestamp: 500 }, { id: "12", editedTimestamp: 3000 }]; },
    mirrored: () => ["10", "11", "13", "14"],
    linked: (id) => id !== "12",
    gone: async (_, id) => id === "13",
    actual: async (message) => (message.id === "11" ? [{ userId: "u", emoji: "x" }] : null),
    bridged: () => [],
    edit: async (message) => { done.push("edit " + message.id); },
    remove: async (_, id) => { done.push("delete " + id); },
    react: async (_, message, item, removed) => { done.push("react " + message.id + " " + item.emoji + " " + String(removed)); },
    failed: (place) => { done.push("failed " + place); }
  });
  assert.deepEqual(done, ["edit 10", "react 11 x false", "delete 13", "failed broken"]);
  assert.deepEqual(result, { edits: 1, deletes: 1, reactions: 1 });
});
