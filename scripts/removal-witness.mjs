import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const FORUM = "forum-discussion";
const targets = (event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]);

export function judge(result) {
  assert.equal(result.posts.length, 3, "three posts did not cross");
  assert.deepEqual(result.emojiCleared, [result.party], "removing one emoji did not remove exactly that reaction");
  assert.ok(result.allCleared.includes(result.thumb), "removing all reactions did not remove the remaining one");
  const covering = result.deletions.filter((deletion) => deletion.targets.some((target) => result.posts.some((post) => post.id === target)));
  for (const post of result.posts) assert.ok(covering.some((deletion) => deletion.pubkey === post.pubkey && deletion.targets.includes(post.id)), "the bulk delete left a copy in Zellous");
  assert.equal(covering.length, 1, "a bulk delete of one author did not cross as one deletion");
  for (const [name, item] of [["thread line", result.threadLine], ["thread notice", result.threadNotice], ["forum reply", result.forumReply], ["forum post", result.forumPost]]) assert.ok(item && item.removedBy.includes(item.pubkey), "deleting on Discord left the " + name + " without a deletion by its author key");
}

function selfTest() {
  const posts = ["a", "b", "c"].map((id) => ({ id, pubkey: "k" }));
  const item = { id: "t", pubkey: "k", removedBy: ["k"] };
  const good = { posts, threadLine: item, threadNotice: item, forumReply: item, forumPost: item, party: "r1", thumb: "r2", emojiCleared: ["r1"], allCleared: ["r2"], deletions: [{ pubkey: "k", targets: ["a", "b", "c"] }] };
  judge(good);
  const bad = [{ posts: posts.slice(0, 2) }, { emojiCleared: ["r1", "r2"] }, { emojiCleared: [] }, { allCleared: [] }, { deletions: [{ pubkey: "k", targets: ["a", "b"] }] }, { deletions: [{ pubkey: "other", targets: ["a", "b", "c"] }] }, { deletions: posts.map((post) => ({ pubkey: "k", targets: [post.id] })) }, { threadLine: null }, { threadNotice: { ...item, removedBy: [] } }, { forumReply: { ...item, removedBy: ["other"] } }, { forumPost: { ...item, removedBy: [] } }];
  for (const change of bad) assert.throws(() => judge({ ...good, ...change }));
  console.log("REMOVAL_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
}

async function main() {
  const { loadConfigFromEnvFile } = await import("../dist/config.js");
  const { ownerHex, resolveServerId } = await import("../dist/identity.js");
  const { channelRoot } = await import("../dist/live/source.js");
  const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");
  useWebSocketImplementation(globalThis.WebSocket);
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const root = channelRoot(resolveServerId(config, ownerHex(config)), CHANNEL);
  const label = "zdbtest-" + randomBytes(4).toString("hex");
  const pool = new SimplePool();
  const startedAt = Math.floor(Date.now() / 1000) - 5;
  const base = "/channels/" + CHANNEL + "/messages";
  const discordIds = [];
  const threadIds = [];

  const query = async (filter) => (await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])])).filter((event) => verifyEvent(event));
  const until = async (name, probe, ms = 75000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) { console.log("REMOVAL_OK " + name); return value; }
      if (Date.now() > deadline) throw new Error("timed out waiting for " + name);
      await sleep(2500);
    }
  };
  const removedBy = async (ids) => ids.length === 0 ? [] : query({ kinds: [5], "#e": ids, limit: 50 });

  try {
    const result = {};
    for (const index of [1, 2, 3]) discordIds.push((await rest("POST", base, { content: label + " removal " + String(index), allowed_mentions: { parse: [] } })).id);
    result.posts = await until("three posts bridged", async () => {
      const found = (await query({ kinds: [42], "#e": [root], since: startedAt, limit: 100 })).filter((event) => event.content.startsWith(label + " removal"));
      return found.length === 3 ? found.map((event) => ({ id: event.id, pubkey: event.pubkey })) : null;
    });
    const first = base + "/" + discordIds[0] + "/reactions";
    const party = encodeURIComponent("🎉");
    await rest("PUT", first + "/" + party + "/@me");
    await rest("PUT", first + "/" + encodeURIComponent("👍") + "/@me");
    const reactions = await until("two reactions bridged", async () => {
      const found = await query({ kinds: [7], "#e": result.posts.map((post) => post.id), limit: 20 });
      return found.some((event) => event.content === "🎉") && found.some((event) => event.content === "👍") ? found : null;
    });
    result.party = reactions.find((event) => event.content === "🎉").id;
    result.thumb = reactions.find((event) => event.content === "👍").id;
    const both = [result.party, result.thumb];
    await rest("DELETE", first + "/" + party);
    await until("one emoji cleared", async () => (await removedBy([result.party])).length > 0);
    result.emojiCleared = [...new Set((await removedBy(both)).flatMap(targets).filter((id) => both.includes(id)))];
    await rest("DELETE", first);
    result.allCleared = await until("all reactions cleared", async () => { const found = (await removedBy([result.thumb])).flatMap(targets); return found.length > 0 ? found : null; });
    await rest("POST", base + "/bulk-delete", { messages: discordIds });
    result.deletions = await until("bulk delete crossed", async () => {
      const found = await removedBy(result.posts.map((post) => post.id));
      const covered = new Set(found.flatMap(targets));
      return result.posts.every((post) => covered.has(post.id)) ? found.map((event) => ({ pubkey: event.pubkey, targets: targets(event) })) : null;
    });
    discordIds.length = 0;
    const found = async (filter, text) => (await query({ ...filter, since: startedAt, limit: 100 })).find((event) => event.content.includes(text)) ?? null;
    const removal = async (event) => { const deletions = await removedBy([event.id]); return deletions.length === 0 ? null : { id: event.id, pubkey: event.pubkey, removedBy: deletions.map((item) => item.pubkey) }; };
    const starter = await rest("POST", base, { content: label + " thread starter", allowed_mentions: { parse: [] } });
    discordIds.push(starter.id);
    const thread = await rest("POST", base + "/" + starter.id + "/threads", { name: label + " thread", auto_archive_duration: 60 });
    threadIds.push(thread.id);
    await rest("POST", "/channels/" + thread.id + "/messages", { content: label + " inside the thread", allowed_mentions: { parse: [] } });
    const chat = { kinds: [42], "#e": [root] };
    const line = await until("thread line bridged", () => found(chat, label + " inside the thread"));
    const notice = await until("thread notice bridged", () => found(chat, "new thread: " + label));
    const forum = (await rest("GET", "/guilds/" + config.discordGuildId + "/channels")).find((channel) => channel.type === 15 && channel.name === FORUM);
    assert.ok(forum, "the forum channel " + FORUM + " is gone");
    const post = await rest("POST", "/channels/" + forum.id + "/threads", { name: label + " forum", message: { content: label + " forum post", allowed_mentions: { parse: [] } } });
    threadIds.push(post.id);
    const forumRoot = channelRoot(resolveServerId(config, ownerHex(config)), forum.id);
    const bridgedPost = await until("forum post bridged", () => found({ kinds: [11], "#e": [forumRoot] }, label + " forum post"), 120000);
    const reply = await rest("POST", "/channels/" + post.id + "/messages", { content: label + " forum answer", allowed_mentions: { parse: [] } });
    const bridgedReply = await until("forum reply bridged", () => found({ kinds: [1111], "#e": [bridgedPost.id] }, label + " forum answer"), 120000);
    await rest("DELETE", "/channels/" + post.id + "/messages/" + reply.id);
    result.forumReply = await until("forum reply removal crossed", () => removal(bridgedReply));
    await rest("DELETE", "/channels/" + post.id);
    threadIds.pop();
    result.forumPost = await until("forum post removal crossed", () => removal(bridgedPost));
    await rest("DELETE", "/channels/" + thread.id);
    threadIds.pop();
    result.threadLine = await until("thread line removal crossed", () => removal(line));
    result.threadNotice = await until("thread notice removal crossed", () => removal(notice));
    await rest("DELETE", base + "/" + starter.id);
    discordIds.length = 0;
    const still = await query({ ids: [bridgedPost.id, bridgedReply.id] });
    console.log("REMOVAL_FORUM_RELAYS events still served by at least one relay after deletion: " + String(still.length));
    judge(result);
    console.log("REMOVAL_WITNESS_PASS posts=3 thread=2 forum=2 deletions=" + String(result.deletions.length) + " label=" + label);
  } finally {
    for (const id of threadIds) await rest("DELETE", "/channels/" + id).catch((error) => console.log("REMOVAL_CLEANUP_FAILED " + id + " " + String(error.message).slice(0, 120)));
    for (const id of discordIds) await rest("DELETE", base + "/" + id).catch((error) => console.log("REMOVAL_CLEANUP_FAILED " + id + " " + String(error.message).slice(0, 120)));
    pool.close(config.nostrRelays);
  }
}

if (process.argv.includes("--self-test")) selfTest();
else await main().then(() => setTimeout(() => process.exit(0), 500));
