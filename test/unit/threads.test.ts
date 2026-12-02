import assert from "node:assert/strict";
import test from "node:test";
import { isThreadChannel, mirrorScope, threadContent } from "../../src/live/threads.js";

const thread = (over: Record<string, unknown> = {}) => ({ type: 11, parentId: "p", guildId: "g", locked: false, name: "plans", isThread: () => true, ...over });
const parents = (id: string) => (id === "p" ? "text" : id === "f" ? "forum" : null);

test("only public, unlocked threads of bridged text channels are mirrored", () => {
  assert.deepEqual(mirrorScope("t", thread(), "g", parents), { threadId: "t", parentId: "p", name: "plans" });
  assert.ok(mirrorScope("t", thread({ type: 10 }), "g", parents));
  for (const refused of [{ type: 12 }, { type: undefined }, { locked: true }, { locked: null }, { locked: undefined }, { parentId: "f" }, { parentId: "unbridged" }, { guildId: "other" }]) assert.equal(mirrorScope("t", thread(refused), "g", parents), null, JSON.stringify(refused));
});

test("a mirrored line names the thread and links back to the message", () => {
  const text = threadContent("g", { threadId: "t", parentId: "p", name: "plans" }, "m", "hello");
  assert.equal(text, "🧵 plans: hello\nhttps://discord.com/channels/g/t/m");
  assert.equal(isThreadChannel(thread()), true);
  assert.equal(isThreadChannel({ isThread: () => false }), false);
  assert.equal(isThreadChannel(undefined), false);
});
