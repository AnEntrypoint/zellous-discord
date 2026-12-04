import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";

const CHANNEL = "805320534370943016";
const targets = (event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]);

export function judge(result) {
  assert.equal(result.posts.length, 3, "three posts did not cross");
  assert.deepEqual(result.emojiCleared, [result.party], "removing one emoji did not remove exactly that reaction");
  assert.ok(result.allCleared.includes(result.thumb), "removing all reactions did not remove the remaining one");
  const covering = result.deletions.filter((deletion) => deletion.targets.some((target) => result.posts.some((post) => post.id === target)));
  for (const post of result.posts) assert.ok(covering.some((deletion) => deletion.pubkey === post.pubkey && deletion.targets.includes(post.id)), "the bulk delete left a copy in Zellous");
  assert.equal(covering.length, 1, "a bulk delete of one author did not cross as one deletion");
}

function selfTest() {
  const posts = ["a", "b", "c"].map((id) => ({ id, pubkey: "k" }));
  const good = { posts, party: "r1", thumb: "r2", emojiCleared: ["r1"], allCleared: ["r2"], deletions: [{ pubkey: "k", targets: ["a", "b", "c"] }] };
  judge(good);
  const bad = [{ posts: posts.slice(0, 2) }, { emojiCleared: ["r1", "r2"] }, { emojiCleared: [] }, { allCleared: [] }, { deletions: [{ pubkey: "k", targets: ["a", "b"] }] }, { deletions: [{ pubkey: "other", targets: ["a", "b", "c"] }] }, { deletions: posts.map((post) => ({ pubkey: "k", targets: [post.id] })) }];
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
    judge(result);
    console.log("REMOVAL_WITNESS_PASS posts=3 deletions=" + String(result.deletions.length) + " label=" + label);
  } finally {
    for (const id of discordIds) await rest("DELETE", base + "/" + id).catch((error) => console.log("REMOVAL_CLEANUP_FAILED " + id + " " + String(error.message).slice(0, 120)));
    pool.close(config.nostrRelays);
  }
}

if (process.argv.includes("--self-test")) selfTest();
else await main().then(() => setTimeout(() => process.exit(0), 500));
