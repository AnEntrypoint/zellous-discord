import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const CHANNEL = "805320534370943016";

function judge(result) {
  assert.ok(result.public.copies === 1 && result.public.named && result.public.marked && result.public.linked, "a public thread message did not arrive once with the author name, the thread mark and a link back");
  assert.ok(result.edited, "an edit inside a public thread did not arrive");
  assert.ok(result.deleted, "a delete inside a public thread did not arrive");
  assert.ok(result.reply.inThread && !result.reply.inChannel, "a Zellous reply did not go back into the thread");
  assert.ok(result.reaction, "a Zellous reaction did not reach the thread message");
  assert.equal(result.privateEvents, 0, "something from a private thread was published to the relays");
  assert.equal(result.lockedEvents, 0, "a message in a locked thread was published to the relays");
  assert.equal(result.left, 0, "test threads or messages were left behind");
}

if (process.argv.includes("--self-test")) {
  const good = { public: { copies: 1, named: true, marked: true, linked: true }, edited: true, deleted: true, reply: { inThread: true, inChannel: false }, reaction: true, privateEvents: 0, lockedEvents: 0, left: 0 };
  judge(good);
  for (const bad of [{ public: { ...good.public, copies: 0 } }, { public: { ...good.public, linked: false } }, { edited: false }, { deleted: false }, { reply: { inThread: false, inChannel: true } }, { reaction: false }, { privateEvents: 1 }, { lockedEvents: 1 }, { left: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("THREAD_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { SimplePool, verifyEvent } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot, discordMessageKey } = await import("../dist/live/source.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const serverId = resolveServerId(config, ownerHex(config));
const root = channelRoot(serverId, CHANNEL);
const me = (await rest("GET", "/users/@me")).id;
const botKey = getPublicKey(discordMessageKey(config, me));
const noticeKey = getPublicKey(discordMessageKey(config, "discord-notices"));
const label = "zdbtest-" + randomBytes(4).toString("hex");
const startedAt = Math.floor(Date.now() / 1000) - 5;
const pool = new SimplePool();
const key = generateSecretKey();
const threads = [];
const channelMessages = [];
const published = [];
const query = async (filter) => (await pool.querySync(config.nostrRelays, filter, { maxWait: 6000 })).filter((event) => verifyEvent(event));
const bridged = async () => await query({ kinds: [42], authors: [botKey, noticeKey], since: startedAt, limit: 200 });
const until = async (name, probe, ms = 45000) => { const deadline = Date.now() + ms; for (;;) { const value = await probe(); if (value) { console.log("THREAD_OK " + name); return value; } assert.ok(Date.now() < deadline, "timed out waiting for " + name); await sleep(2000); } };
const send = async (channel, content) => (await rest("POST", "/channels/" + channel + "/messages", { content, allowed_mentions: { parse: [] } })).id;
async function publish(kind, tags, content) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key);
  await acquireRelayBudget(config, 1);
  await Promise.any(pool.publish(config.nostrRelays, event));
  if (kind !== 5) published.push(event.id);
  return event;
}

const result = { public: { copies: 0, named: false, marked: false, linked: false }, edited: false, deleted: false, reply: { inThread: false, inChannel: false }, reaction: false, privateEvents: -1, lockedEvents: -1, left: 0 };
try {
  const starter = await send(CHANNEL, label + " thread starter (test, removed shortly)");
  channelMessages.push(starter);
  const open = (await rest("POST", "/channels/" + CHANNEL + "/messages/" + starter + "/threads", { name: label + " open", auto_archive_duration: 60 })).id;
  threads.push(open);
  const secret = (await rest("POST", "/channels/" + CHANNEL + "/threads", { name: label + " private", type: 12, auto_archive_duration: 60 })).id;
  threads.push(secret);
  const sealed = (await rest("POST", "/channels/" + CHANNEL + "/threads", { name: label + " sealed", type: 11, auto_archive_duration: 60 })).id;
  threads.push(sealed);
  await rest("PATCH", "/channels/" + sealed, { locked: true });
  await sleep(4000);
  await send(secret, label + " privatewords");
  await send(sealed, label + " lockedwords");
  const inside = await send(open, label + " openwords");
  const mirrored = await until("public thread message in zellous", async () => (await bridged()).find((event) => event.content.includes(label + " openwords")));
  const profile = (await query({ kinds: [0], authors: [botKey] })).sort((a, b) => b.created_at - a.created_at)[0];
  result.public = { copies: 0, named: Boolean(profile && JSON.parse(profile.content).name), marked: mirrored.content.startsWith("🧵 " + label + " open: "), linked: mirrored.content.includes("https://discord.com/channels/" + config.discordGuildId + "/" + open + "/" + inside) };
  await sleep(8000);
  result.public.copies = (await bridged()).filter((event) => event.content.includes(label + " openwords")).length;
  const answer = await publish(42, [["e", root, "", "root"], ["e", mirrored.id, "", "reply"]], label + " zellousanswer");
  await until("zellous reply inside the thread", async () => (await rest("GET", "/channels/" + open + "/messages?limit=20")).find((item) => item.content.includes(label + " zellousanswer")));
  result.reply = { inThread: true, inChannel: (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=20")).some((item) => item.content.includes(label + " zellousanswer")) };
  await publish(7, [["e", mirrored.id], ["k", "42"], ["p", botKey]], "🔥");
  result.reaction = Boolean(await until("zellous reaction on the thread message", async () => (await rest("GET", "/channels/" + open + "/messages/" + inside)).reactions?.some((entry) => entry.emoji.name === "🔥")));
  await rest("PATCH", "/channels/" + open + "/messages/" + inside, { content: label + " openwords changed", allowed_mentions: { parse: [] } });
  const changed = await until("thread edit in zellous", async () => (await bridged()).find((event) => event.content.includes(label + " openwords changed")));
  result.edited = true;
  await rest("DELETE", "/channels/" + open + "/messages/" + inside);
  result.deleted = Boolean(await until("thread delete in zellous", async () => (await query({ kinds: [5], "#e": [changed.id], limit: 5 })).length > 0));
  await publish(5, [["e", answer.id]], "deleted");
  await sleep(8000);
  const all = await bridged();
  const anywhere = [...all, ...(await query({ kinds: [42], "#e": [root, channelRoot(serverId, secret), channelRoot(serverId, sealed)], since: startedAt, limit: 100 }))];
  result.privateEvents = new Set(anywhere.filter((event) => event.content.includes(label + " privatewords") || event.content.includes(label + " private") || event.content.includes(secret)).map((event) => event.id)).size;
  result.lockedEvents = new Set(anywhere.filter((event) => event.content.includes(label + " lockedwords")).map((event) => event.id)).size;
} catch (error) {
  console.error("THREAD_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
for (const thread of threads) await rest("DELETE", "/channels/" + thread).catch(() => undefined);
for (const id of channelMessages) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + id).catch(() => undefined);
await sleep(8000);
for (const id of published) await publish(5, [["e", id]], "deleted").catch(() => undefined);
for (const notice of (await query({ kinds: [42], authors: [noticeKey], since: startedAt, limit: 50 })).filter((event) => event.content.includes(label))) { await acquireRelayBudget(config, 1); await Promise.any(pool.publish(config.nostrRelays, finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [["e", notice.id]], content: "deleted" }, discordMessageKey(config, "discord-notices")))).catch(() => undefined); }
const recent = await rest("GET", "/channels/" + CHANNEL + "/messages?limit=30");
for (const notice of recent.filter((item) => item.type === 18 && item.content.includes(label))) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + notice.id).catch(() => undefined);
result.left = (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=30")).filter((item) => item.content.includes(label)).length;
console.log("THREAD_EVIDENCE " + JSON.stringify(result));
pool.destroy();
if (!process.exitCode) { try { judge(result); console.log("THREAD_WITNESS_PASS label=" + label); } catch (error) { console.error("THREAD_WITNESS_FAIL " + error.message); process.exitCode = 1; } }
process.exit(process.exitCode ?? 0);
