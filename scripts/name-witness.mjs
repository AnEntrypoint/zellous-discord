import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();

function judge(result) {
  assert.ok(result.posts.length >= 5, "a cold, warm or owner post is missing");
  for (const post of result.posts) {
    assert.ok(post.expected, "no name is known for " + post.kind);
    assert.ok(!/Zellous guest|npub1/.test(post.shown), post.kind + " posted under the pubkey fallback: " + post.shown);
    assert.equal(post.shown, post.expected, post.kind + " did not post under the name Zellous shows");
  }
  assert.equal(result.left, 0, "test messages were left behind");
}

const good = { posts: ["cold", "warm", "reserved", "owner cold", "owner warm"].map((kind) => ({ kind, expected: "n", shown: "n" })), left: 0 };

if (process.argv.includes("--self-test")) {
  judge(good);
  const swap = (shown) => ({ posts: [{ kind: "cold", expected: "n", shown }, ...good.posts.slice(1)] });
  for (const bad of [swap("Zellous guest cz42"), swap("npub1nz9...cz42"), swap("other"), { posts: good.posts.slice(1) }, { left: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("NAME_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { bridgeSecretKey, ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot } = await import("../dist/live/source.js");
const { cleanName } = await import("../dist/live/names.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");
const { dtag } = await import("../dist/nostr.js");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const owner = ownerHex(config);
const serverId = resolveServerId(config, owner);
const root = channelRoot(serverId, CHANNEL);
const label = "zdbtest-" + randomBytes(4).toString("hex");
const pool = new SimplePool();
const startedAt = Date.now();
const made = [];

async function publish(secretKey, template, relays = config.nostrRelays) {
  await acquireRelayBudget(config, 1);
  const event = finalizeEvent({ created_at: Math.floor(Date.now() / 1000), ...template }, secretKey);
  const outcomes = await Promise.allSettled(pool.publish(relays, event));
  assert.ok(outcomes.some((outcome) => outcome.status === "fulfilled"), "no relay accepted a test event");
  return event;
}

async function post(kind, secretKey, expected) {
  const text = label + " (test, removed in a minute) name check " + kind;
  const event = await publish(secretKey, { kind: 42, tags: [["e", root, "", "root"]], content: text });
  made.push({ secretKey, id: event.id });
  const deadline = Date.now() + 90000;
  for (;;) {
    const found = (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=15")).find((message) => message.content.includes(text));
    if (found) return { kind, expected, shown: found.webhook_id ? found.author.username : "(no webhook)", seconds: Math.round((Date.parse(found.timestamp) - event.created_at * 1000) / 1000) };
    assert.ok(Date.now() < deadline, "the " + kind + " post never reached Discord");
    await sleep(2000);
  }
}

async function ownerName() {
  const nick = await pool.querySync(config.nostrRelays, { kinds: [30078], authors: [owner], "#d": [dtag("nick", serverId)] }, { maxWait: 8000 });
  const profile = await pool.querySync(config.nostrRelays, { kinds: [0], authors: [owner] }, { maxWait: 8000 });
  const newest = (events) => events.filter((event) => verifyEvent(event)).sort((a, b) => b.created_at - a.created_at)[0];
  const read = (event) => event ? JSON.parse(event.content) : {};
  return cleanName(read(newest(nick)).nick) || cleanName(read(newest(profile)).name);
}

async function cleanup() {
  for (const item of made) await publish(item.secretKey, { kind: 5, tags: [["e", item.id]], content: "deleted" }).catch(() => undefined);
  await sleep(12000);
  let left = 0;
  for (const message of (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=40")).filter((item) => item.content.includes(label))) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + message.id).catch(() => { left += 1; });
  left += (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=40")).filter((item) => item.content.includes(label)).length;
  return left;
}

const result = { posts: [] };
try {
  const key = generateSecretKey();
  const name = "zdb name " + label.slice(-8);
  const single = config.nostrRelays.find((url) => url.includes("primal")) ?? config.nostrRelays[0];
  await publish(key, { kind: 0, tags: [], content: JSON.stringify({ name, about: "bridge test identity " + getPublicKey(key).slice(0, 8) }) }, [single]);
  await sleep(3000);
  result.posts.push(await post("cold", key, name));
  result.posts.push(await post("warm", key, name));
  const reserved = generateSecretKey();
  await publish(reserved, { kind: 0, tags: [], content: JSON.stringify({ name: "discord clyde " + label.slice(-4) }) });
  await sleep(3000);
  result.posts.push(await post("reserved words", reserved, "dis-cord cl-yde " + label.slice(-4)));
  const expected = await ownerName();
  const ownerKey = bridgeSecretKey(config);
  assert.equal(getPublicKey(ownerKey), owner, "the configured key is not the owner key");
  result.posts.push(await post("owner cold", ownerKey, expected));
  await sleep(12000);
  result.posts.push(await post("owner warm", ownerKey, expected));
} catch (error) {
  console.error("NAME_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
result.left = await cleanup();
console.log("NAME_EVIDENCE " + JSON.stringify(result) + " ms=" + String(Date.now() - startedAt));
if (!process.exitCode) { judge(result); console.log("NAME_WITNESS_PASS label=" + label); }
pool.destroy();
process.exit(process.exitCode ?? 0);
