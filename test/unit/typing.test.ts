import assert from "node:assert/strict";
import test from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from "nostr-tools/pure";
import { DISCORD_TYPING_REPEAT_MS, TypingRelay, TYPING_KIND } from "../../src/live/typing.js";

function rig() {
  const clock = { at: 1_000_000_000_000 };
  const published: Event[] = [];
  const posts: string[] = [];
  const names: string[] = [];
  const keys = new Map<string, Uint8Array>();
  const subscriptions: string[][] = [];
  const relay = new TypingRelay({
    rootFor: (channelId) => "root-" + channelId,
    keyFor: (userId) => { const key = keys.get(userId) ?? generateSecretKey(); keys.set(userId, key); return key; },
    publish: (event) => { published.push(event); },
    announce: (_, name) => { names.push(name); },
    subscribe: (_, filters) => { subscriptions.push((filters[0] as { "#e": string[] })["#e"]); },
    unsubscribe: () => undefined,
    post: async (channelId) => { posts.push(channelId); },
    failed: () => undefined
  }, () => clock.at);
  relay.watch(["10", "11"]);
  const typed = (key: Uint8Array, root: string, ago = 0) => finalizeEvent({ kind: TYPING_KIND, created_at: Math.floor(clock.at / 1000) - ago, tags: [["e", root, "", "root"]], content: "" }, key);
  return { relay, clock, published, posts, names, keys, subscriptions, typed };
}

test("a Discord typist shows as themself in the same Zellous channel", () => {
  const { relay, published, names, keys } = rig();
  assert.equal(relay.fromDiscord({ userId: "7", channelId: "10", name: "Ann", avatarUrl: null }), true);
  assert.equal(published[0].pubkey, getPublicKey(keys.get("7")!));
  assert.deepEqual(published[0].tags, [["e", "root-10", "", "root"]]);
  assert.deepEqual(names, ["Ann"]);
  assert.equal(relay.fromDiscord({ userId: "7", channelId: "10", name: "Ann", avatarUrl: null }), false);
  assert.equal(relay.fromDiscord({ userId: "7", channelId: "99", name: "Ann", avatarUrl: null }), false);
});

test("a Zellous typist shows in the Discord channel, at most once per interval", () => {
  const { relay, clock, posts, typed } = rig();
  const key = generateSecretKey();
  assert.equal(relay.fromZellous(typed(key, "root-11")), true);
  assert.equal(relay.fromZellous(typed(generateSecretKey(), "root-11")), false);
  clock.at += DISCORD_TYPING_REPEAT_MS;
  assert.equal(relay.fromZellous(typed(key, "root-11")), true);
  assert.equal(relay.fromZellous(typed(key, "root-99")), false);
  assert.equal(relay.fromZellous(typed(key, "root-10", 120)), false);
  assert.deepEqual(posts, ["11", "11"]);
});

test("typing the bridge published itself never echoes back to Discord", () => {
  const { relay, posts, published } = rig();
  relay.fromDiscord({ userId: "7", channelId: "10", name: "", avatarUrl: null });
  assert.equal(relay.fromZellous(published[0]), false);
  assert.deepEqual(posts, []);
});

test("watching the same channels does not resubscribe", () => {
  const { relay, subscriptions } = rig();
  relay.watch(["11", "10"]);
  relay.watch(["10"]);
  assert.equal(subscriptions.length, 2);
});
