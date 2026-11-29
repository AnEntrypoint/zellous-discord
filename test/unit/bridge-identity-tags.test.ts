import test from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey } from "nostr-tools/pure";
import { bridgedMessageEvent, identityTags } from "../../src/live/source.js";
import { buildForumPost, buildForumReply } from "../../src/forum/events.js";

const avatar = "https://cdn.discordapp.com/guilds/1/users/2/avatars/h.png?size=128";

test("a bridged kind 42 carries the bridge tag, the legacy attribution tag, zdb-name and zdb-avatar", () => {
  const event = bridgedMessageEvent(generateSecretKey(), "root", "hello", "Nick", avatar, [["p", "abc"]]);
  assert.equal(event.kind, 42);
  assert.deepEqual(event.tags.filter((tag: string[]) => tag[0] === "zdb-name"), [["zdb-name", "Nick"]]);
  assert.deepEqual(event.tags.filter((tag: string[]) => tag[0] === "zdb-avatar"), [["zdb-avatar", avatar]]);
  assert.ok(event.tags.some((tag: string[]) => tag[0] === "t" && tag[1] === "zdb-bridge"));
  assert.ok(event.tags.some((tag: string[]) => tag[0] === "t" && tag[1] === "zdb-user:Nick"));
  assert.ok(event.tags.some((tag: string[]) => tag[0] === "p"));
});

test("a non-https or missing avatar adds no zdb-avatar tag and the name is capped at 64", () => {
  assert.deepEqual(identityTags("a", null), [["zdb-name", "a"]]);
  assert.deepEqual(identityTags("a", "http://x/y.png"), [["zdb-name", "a"]]);
  assert.equal(identityTags("x".repeat(80), avatar)[0][1].length, 64);
});

test("forum posts and replies carry the same identity tags", () => {
  const key = generateSecretKey();
  const post = buildForumPost(key, "server", "123", "title", "body", "Nick", 1700000000, avatar);
  const reply = buildForumReply(key, "postid", "postpub", "body", "Nick", 1700000001, avatar);
  for (const event of [post, reply]) {
    assert.ok(event.tags.some((tag: string[]) => tag[0] === "zdb-name" && tag[1] === "Nick"));
    assert.ok(event.tags.some((tag: string[]) => tag[0] === "zdb-avatar" && tag[1] === avatar));
  }
});
