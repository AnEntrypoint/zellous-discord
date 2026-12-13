import test from "node:test";
import assert from "node:assert/strict";
import { baselineOf } from "../../src/live/channel-follow.js";
import { channelStateContent } from "../../src/nostr.js";

const owner = "a".repeat(64);
const role = "b".repeat(64);
const channels = (count: number) => Array.from({ length: count }, (_, index) => ({ id: String(index + 1), name: "c" + String(index), type: 0 }));
const copy = (pubkey: string, created_at: number, count: number) => ({ pubkey, created_at, content: channelStateContent(channels(count), []) });

test("the Bridge role's own list is the baseline when the role signs, not the owner's empty retirement copy", () => {
  assert.equal(baselineOf([copy(owner, 200, 0), copy(role, 100, 14)], role).channels.length, 14);
});

test("the owner's newest copy is the baseline when the owner signs", () => {
  assert.equal(baselineOf([copy(owner, 200, 0), copy(role, 300, 14)], owner).channels.length, 0);
});

test("with no copy by the signer the baseline is empty", () => {
  assert.equal(baselineOf([copy(owner, 200, 3)], role).channels.length, 0);
  assert.deepEqual(baselineOf([], role), { channels: [], categories: [] });
});
