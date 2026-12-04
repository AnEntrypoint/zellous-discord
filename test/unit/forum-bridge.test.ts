import type { Event } from "nostr-tools";
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { generateSecretKey } from "nostr-tools/pure";
import { pathToFileURL } from "node:url";
import { loadConfig } from "../../src/config.js";
import { publicKeyHex } from "../../src/identity.js";
import { ForumBridge } from "../../src/forum/bridge.js";
import type { DiscordAuthorBar } from "../../src/live/discord-authors.js";
import { buildForumPost, buildForumReply, snowflakeMs } from "../../src/forum/events.js";
import { ForumStore } from "../../src/forum/store.js";
import { Logger } from "../../src/logger.js";
import { discordMessageKey, liveClientAuthor } from "../../src/live/source.js";
import { tempDir } from "../tmp.js";

const serverId = "ownerhex:discord-367741339393327104";
const forumId = "1046993089752993792";
const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "", BRIDGE_STATE_DIR: tempDir("zdb-forum-seed-") });
const logger = new Logger("error", function() {});

function harness(startedAt = Date.now(), authors: DiscordAuthorBar | null = null) {
  const published: Event[] = [];
  const calls: Array<{ method: string; path: string; body?: Body }> = [];
  const pool = { publish: (event: Event) => { published.push(event); }, subscribe: () => {}, unsubscribe: () => {} };
  const dir = tempDir("zdb-forum-");
  const store = new ForumStore(dir, startedAt);
  const threads: Array<{ id: string; name?: string; parent_id: string }> = [];
  const messages: Record<string, DiscordMsg[]> = {};
  let nextId = 2000000000000000000n;
  const call = async (_config: unknown, method: string, path: string, body?: Body) => {
    calls.push({ method, path, body });
    if (method === "GET" && path.includes("/threads/active")) return { threads };
    if (method === "GET" && path.includes("/threads/archived/public")) return { threads: [], has_more: false };
    const starter = path.match(/\/channels\/(\d+)\/messages\/(\d+)$/);
    if (method === "GET" && starter) return (messages[starter[1]] ?? []).find((message) => message.id === starter[2]) ?? null;
    const list = path.match(/\/channels\/(\d+)\/messages\?after=(\d+)/);
    if (method === "GET" && list) return (messages[list[1]] ?? []).filter((message) => BigInt(message.id) > BigInt(list[2]));
    if (method === "POST" && path === "/channels/" + forumId + "/threads") {
      nextId += 1n;
      const id = String(nextId);
      threads.push({ id, name: body?.name, parent_id: forumId });
      messages[id] = [{ id, type: 0, content: body?.message?.content ?? "", author: { id: "999", username: "ear", bot: true } }];
      return { id };
    }
    const post = path.match(/^\/channels\/(\d+)\/messages$/);
    if (method === "POST" && post) {
      nextId += 1n;
      const id = String(nextId);
      (messages[post[1]] ??= []).push({ id, type: 0, content: body?.content ?? "", author: { id: "999", username: "ear", bot: true } });
      return { id };
    }
    return null;
  };
  const bridge = new ForumBridge(config, serverId, logger, pool, () => [forumId], store, call as never, async () => {}, null, null, authors);
  return { bridge, published, calls, threads, messages, store };
}

interface Body {
  name?: string;
  content?: string;
  message?: { content?: string };
}

interface DiscordMsg {
  id: string;
  type: number;
  content: string;
  author: { id: string; username: string; bot: boolean; global_name?: string };
}

function tagOf(event: Event, key: string): string {
  return event.tags.find((tag) => tag[0] === key)?.[1] ?? "";
}

interface ForumInternals {
  _scope(room: string, serverId: string): Promise<void>;
  _applyPost(room: string, post: Event): void;
  _applyReply(reply: Event): void;
}

test("forum events are listed by the wireweave client forum module with the right author", async function() {
  const key = discordMessageKey(config, "111");
  const post = buildForumPost(key, serverId, forumId, "Short post", "hello world", "alice", 1000);
  const reply = buildForumReply(key, post.id, post.pubkey, "first reply", "alice", 1001);
  const { Forum } = await import(pathToFileURL(join(process.cwd(), "node_modules/wireweave/src/forum.js")).href);
  const relayPool = { publish() {}, subscribe(_id: string, _filters: unknown, _event: unknown, eose?: () => void) { if (eose) setTimeout(eose, 0); }, unsubscribe() {}, eoseFromAll(done: () => void) { return done; } };
  const forum = new Forum({ relayPool, auth: { isLoggedIn: () => true } });
  await (forum as unknown as ForumInternals)._scope("room-" + forumId, serverId);
  (forum as unknown as ForumInternals)._applyPost("room-" + forumId, post);
  (forum as unknown as ForumInternals)._applyReply(reply);
  assert.equal(forum.listFor("room-" + forumId).length, 0, "someone else's post is not shown before the relays were asked about removal");
  await new Promise((done) => setTimeout(done, 250));
  const listed = forum.listFor("room-" + forumId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].title, "Short post");
  assert.equal(listed[0].author, publicKeyHex(key));
  assert.equal(listed[0].replyCount, 1);
  assert.equal(forum.repliesFor(post.id)[0].content, "first reply");
  const stranger = buildForumPost(key, serverId, "1", "Other", "x", "alice", 1000);
  (forum as unknown as ForumInternals)._applyPost("room-" + forumId, stranger);
  await new Promise((done) => setTimeout(done, 250));
  assert.equal(forum.listFor("room-" + forumId).length, 1);
  (forum as unknown as { deletions: { claim(event: unknown): boolean } }).deletions.claim({ pubkey: post.pubkey, tags: [["e", post.id]] });
  assert.equal(forum.listFor("room-" + forumId).length, 0, "a post its author removed leaves the view");
});

test("a discord forum post and its replies reach zellous once, under the discord usernames", async function() {
  const h = harness();
  const threadId = "1500000000000000000";
  h.threads.push({ id: threadId, name: "Entropy", parent_id: forumId });
  h.messages[threadId] = [
    { id: threadId, type: 0, content: "starter text", author: { id: "111", username: "alice", global_name: "Alice A", bot: false } },
    { id: "1500000000000000001", type: 0, content: "a reply", author: { id: "222", username: "bob", bot: false } },
    { id: "1500000000000000002", type: 7, content: "", author: { id: "333", username: "carol", bot: false } }
  ];
  await h.bridge.pollDiscord();
  const posts = h.published.filter((event) => event.kind === 11);
  const replies = h.published.filter((event) => event.kind === 1111);
  assert.equal(posts.length, 1);
  assert.equal(replies.length, 1);
  assert.equal(tagOf(posts[0], "title"), "Entropy");
  assert.ok(posts[0].tags.some((tag: string[]) => tag[0] === "t" && tag[1] === "zdb-user:" + encodeURIComponent("Alice A")));
  assert.equal(posts[0].pubkey, publicKeyHex(discordMessageKey(config, "111")));
  assert.equal(replies[0].pubkey, publicKeyHex(discordMessageKey(config, "222")));
  assert.equal(tagOf(replies[0], "E"), posts[0].id);
  assert.equal(posts[0].created_at, Math.floor(snowflakeMs(threadId) / 1000));
  const profiles = h.published.filter((event) => event.kind === 0).map((event) => JSON.parse(event.content).name).sort();
  assert.deepEqual(profiles, ["Alice A", "bob"]);
  await h.bridge.pollDiscord();
  assert.equal(h.published.filter((event) => event.kind === 11).length, 1, "duplicate post on the second poll");
  assert.equal(h.published.filter((event) => event.kind === 1111).length, 1, "duplicate reply on the second poll");
});

test("a zellous forum post and reply reach discord once with a visible username and never echo back", async function() {
  const h = harness();
  const key = generateSecretKey();
  const post = buildForumPost(key, serverId, forumId, "From zellous", "zellous body", "x", Math.floor(Date.now() / 1000));
  const plain = { ...post, tags: post.tags.filter((tag: string[]) => !(tag[0] === "t" && (tag[1] === "zdb-bridge" || String(tag[1]).startsWith("zdb-user:")))) };
  await h.bridge.onZellousPost(plain);
  await h.bridge.onZellousPost(plain);
  const created = h.calls.filter((call) => call.method === "POST" && call.path === "/channels/" + forumId + "/threads");
  assert.equal(created.length, 1, "duplicate discord thread");
  const username = liveClientAuthor(publicKeyHex(key));
  assert.equal(created[0].body?.name, "From zellous");
  assert.equal(created[0].body?.message?.content, "[" + username + "] zellous body");
  const reply = { ...buildForumReply(key, plain.id, plain.pubkey, "zellous reply", "x", Math.floor(Date.now() / 1000)) };
  const plainReply = { ...reply, tags: reply.tags.filter((tag: string[]) => !(tag[0] === "t")) };
  await h.bridge.onZellousReply(plainReply);
  await h.bridge.onZellousReply(plainReply);
  const replied = h.calls.filter((call) => call.method === "POST" && /messages$/.test(call.path));
  assert.equal(replied.length, 1, "duplicate discord reply");
  assert.equal(replied[0].body?.content, "[" + username + "] zellous reply");
  await h.bridge.pollDiscord();
  assert.equal(h.published.filter((event) => event.kind === 11 || event.kind === 1111).length, 0, "zellous content echoed back to zellous");
});

test("bridge events, stale events and unknown forums are never mirrored to discord", async function() {
  const h = harness(Date.now());
  const key = generateSecretKey();
  const bridged = buildForumPost(key, serverId, forumId, "bridged", "x", "alice", Math.floor(Date.now() / 1000));
  const stale = { ...bridged, id: "a".repeat(64), tags: bridged.tags.filter((tag: string[]) => tag[1] !== "zdb-bridge"), created_at: 10 };
  const other = buildForumPost(key, serverId, "1", "other forum", "x", "alice", Math.floor(Date.now() / 1000));
  const otherPlain = { ...other, id: "b".repeat(64), tags: other.tags.filter((tag: string[]) => tag[1] !== "zdb-bridge") };
  await h.bridge.onZellousPost(bridged);
  await h.bridge.onZellousPost(stale);
  await h.bridge.onZellousPost(otherPlain);
  assert.equal(h.calls.filter((call) => call.method === "POST").length, 0);
});

test("the newest threads of every forum are mirrored first so a backlog cannot starve another forum", async function() {
  const h = harness();
  const other = "1497680326343000235";
  for (let index = 0; index < 14; index += 1) {
    const id = String(1400000000000000000n + BigInt(index));
    h.threads.push({ id, name: "old " + String(index), parent_id: forumId });
    h.messages[id] = [{ id, type: 0, content: "old", author: { id: "111", username: "alice", bot: false } }];
  }
  const newest = "1600000000000000000";
  h.threads.push({ id: newest, name: "newest in the other forum", parent_id: other });
  h.messages[newest] = [{ id: newest, type: 0, content: "fresh", author: { id: "222", username: "bob", bot: false } }];
  const bridge = new ForumBridge(config, serverId, logger, { publish: (event: Event) => { h.published.push(event); }, subscribe: () => {}, unsubscribe: () => {} }, () => [forumId, other], h.store, async (_c: unknown, method: string, path: string) => {
    if (method === "GET" && path.includes("/threads/active")) return { threads: h.threads };
    if (method === "GET" && path.includes("/threads/archived/public")) return { threads: [], has_more: false };
    const starter = path.match(/\/channels\/(\d+)\/messages\/(\d+)$/);
    if (method === "GET" && starter) return (h.messages[starter[1]] ?? []).find((message) => message.id === starter[2]) ?? null;
    return [];
  }, async () => {});
  await bridge.pollDiscord();
  const titles = h.published.filter((event) => event.kind === 11).map((event) => tagOf(event, "title"));
  assert.equal(titles.length, 10);
  assert.equal(titles[0], "newest in the other forum");
  await bridge.pollDiscord();
  assert.equal(h.published.filter((event) => event.kind === 11).length, 15, "the backlog drains over the next polls without duplicates");
});


test("a zellous reply that arrives before the discord thread exists is mirrored once after the thread is created", async function() {
  const h = harness();
  const key = generateSecretKey();
  const post = buildForumPost(key, serverId, forumId, "Fast reply", "body", "x", Math.floor(Date.now() / 1000));
  const plain = { ...post, tags: post.tags.filter((tag: string[]) => !(tag[0] === "t" && (tag[1] === "zdb-bridge" || String(tag[1]).startsWith("zdb-user:")))) };
  const reply = buildForumReply(key, plain.id, plain.pubkey, "early reply", "x", Math.floor(Date.now() / 1000));
  const plainReply = { ...reply, tags: reply.tags.filter((tag: string[]) => !(tag[0] === "t")) };
  await h.bridge.onZellousReply(plainReply);
  assert.equal(h.calls.filter((call) => call.method === "POST" && /messages$/.test(call.path)).length, 0);
  await h.bridge.onZellousPost(plain);
  await h.bridge.onZellousReply(plainReply);
  const replied = h.calls.filter((call) => call.method === "POST" && /messages$/.test(call.path));
  assert.equal(replied.length, 1, "queued reply was dropped or duplicated");
  assert.ok(String(replied[0].body?.content).endsWith("early reply"));
});

test("a refused discord author's forum posts and replies stay out of zellous, and are not carried later", async function() {
  const refusedKey = publicKeyHex(discordMessageKey(config, "222"));
  const bannedStarter = publicKeyHex(discordMessageKey(config, "444"));
  let lifted = false;
  const h = harness(Date.now(), { settled: async () => {}, prepare: async () => {}, refused: (pubkey) => !lifted && (pubkey === refusedKey || pubkey === bannedStarter) ? "banned" : null });
  const open = "1500000000000000000";
  const barred = "1600000000000000000";
  h.threads.push({ id: open, name: "Open", parent_id: forumId }, { id: barred, name: "Barred", parent_id: forumId });
  h.messages[open] = [
    { id: open, type: 0, content: "starter text", author: { id: "111", username: "alice", bot: false } },
    { id: "1500000000000000001", type: 0, content: "refused reply", author: { id: "222", username: "bob", bot: false } },
    { id: "1500000000000000002", type: 0, content: "welcome reply", author: { id: "111", username: "alice", bot: false } }
  ];
  h.messages[barred] = [{ id: barred, type: 0, content: "refused starter", author: { id: "444", username: "dan", bot: false } }];
  await h.bridge.pollDiscord();
  lifted = true;
  await h.bridge.pollDiscord();
  const texts = h.published.filter((event) => event.kind !== 0).map((event) => event.content);
  assert.ok(texts.some((text) => text.includes("starter text")));
  assert.ok(texts.some((text) => text.includes("welcome reply")));
  assert.ok(!texts.some((text) => text.includes("refused")));
});
