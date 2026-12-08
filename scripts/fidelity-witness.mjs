import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64");
const replyTag = (event) => event.tags.find((tag) => tag[0] === "e" && tag[3] === "reply")?.[1];
const targets = (event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]);

function judge(result) {
  assert.ok(result.attachmentOnly.content.startsWith("https://") && result.attachmentOnly.imeta, "attachment-only post did not arrive with a url and imeta");
  assert.ok(!/<[#@t]/.test(result.parent.content) && result.parent.content.includes("#") && result.parent.content.includes("UTC"), "raw Discord syntax reached Zellous");
  assert.equal(result.reply.replyTo, result.parent.id, "Discord reply is not threaded");
  assert.ok(result.edit.editOf === result.edit.parentId && result.edit.oldDeleted, "Discord edit did not arrive as a Zellous edit of the original");
  assert.ok(result.zellousEdit.same, "Zellous edit did not edit the Discord message in place");
  assert.ok(result.reaction.arrived && result.reaction.removed, "Discord reaction or its removal did not cross");
  assert.ok(result.discordDelete, "Discord delete did not cross");
  assert.ok(result.pinNotice && result.threadNotice && result.archiveNotice, "pin or thread notice missing");
  assert.ok(result.zellousImage.includes(".png"), "Zellous image-only message did not reach Discord");
  assert.ok(result.zellousReply.includes("replying to") && result.zellousReply.includes("discord.com/channels/"), "Zellous reply is flat in Discord");
  assert.ok(result.long.parts >= 3 && result.long.maxLength <= 2000, "long message was not split");
  assert.ok(result.zellousReaction.added && result.zellousReaction.removed, "Zellous reaction or its removal did not cross");
  assert.ok(result.zellousDelete, "Zellous delete did not remove the Discord messages");
}

const good = { attachmentOnly: { content: "https://x/a.png", imeta: true }, parent: { id: "p", content: "#general at 2025-01-01 00:00 UTC" }, reply: { replyTo: "p" }, edit: { content: "x", editOf: "p", parentId: "p", oldDeleted: true }, zellousEdit: { same: true }, reaction: { arrived: true, removed: true }, discordDelete: true, pinNotice: true, threadNotice: true, archiveNotice: true, zellousImage: "https://x/b.png", zellousReply: "-# ↪ replying to Ann https://discord.com/channels/1/2/3", long: { parts: 3, maxLength: 2000 }, zellousReaction: { added: true, removed: true }, zellousDelete: true };

if (process.argv.includes("--self-test")) {
  judge(good);
  for (const bad of [{ reply: { replyTo: undefined } }, { edit: { content: "x", editOf: undefined, parentId: "p", oldDeleted: true } }, { zellousEdit: { same: false } }, { long: { parts: 1, maxLength: 4000 } }, { zellousDelete: false }, { parent: { id: "p", content: "<#123> UTC" } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("FIDELITY_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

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
const label = "zdbtest-" + randomBytes(4).toString("hex");
const key = generateSecretKey();
const pool = new SimplePool();
const startedAt = Math.floor(Date.now() / 1000) - 5;
const discordIds = new Set();
const zellousIds = [];
let threadId = null;

async function query(filter) {
  const events = await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])]);
  return events.filter((event) => verifyEvent(event));
}

async function until(name, probe, ms = 75000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) { console.log("FIDELITY_OK " + name); return value; }
    if (Date.now() > deadline) throw new Error("timed out waiting for " + name);
    await sleep(2500);
  }
}

const chat = () => query({ kinds: [42], "#e": [root], since: startedAt, limit: 100 });
const bridged = (name, match) => until(name, async () => (await chat()).find(match));
const referencing = (kind, id) => query({ kinds: [kind], "#e": [id], limit: 20 });
const recent = async () => await rest("GET", "/channels/" + CHANNEL + "/messages?limit=50");
const message = async (body) => { const created = await rest("POST", "/channels/" + CHANNEL + "/messages", { allowed_mentions: { parse: [] }, ...body }); discordIds.add(created.id); return created; };

async function publish(kind, tags, content, signer = key) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, signer);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.some((entry) => entry.status === "fulfilled"), "no relay accepted a test event");
  if (kind !== 5) zellousIds.push(event.id);
  return event;
}

async function upload(name) {
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [] } }));
  form.append("files[0]", new Blob([PNG], { type: "image/png" }), name);
  const response = await fetch("https://discord.com/api/v10/channels/" + CHANNEL + "/messages", { method: "POST", headers: { Authorization: "Bot " + config.discordToken.reveal() }, body: form, signal: AbortSignal.timeout(15000) });
  assert.ok(response.ok, "attachment upload failed with " + response.status);
  const created = await response.json();
  discordIds.add(created.id);
  return created;
}

async function run() {
  const result = {};
  const file = label + ".png";
  await upload(file);
  const attachment = await bridged("attachment-only", (event) => event.content.includes(file));
  result.attachmentOnly = { content: attachment.content, imeta: attachment.tags.some((tag) => tag[0] === "imeta") };

  const parentPost = await message({ content: label + " parent in <#" + CHANNEL + "> at <t:1764662400:f>" });
  const parent = await bridged("rendered parent", (event) => event.content.startsWith(label + " parent") && !event.tags.some((tag) => tag[0] === "edit"));
  result.parent = { id: parent.id, content: parent.content };

  const replyPost = await message({ content: label + " child", message_reference: { message_id: parentPost.id } });
  const reply = await bridged("threaded reply", (event) => event.content.endsWith(label + " child"));
  result.reply = { replyTo: replyTag(reply) };

  const emoji = encodeURIComponent("🎉");
  await rest("PUT", "/channels/" + CHANNEL + "/messages/" + parentPost.id + "/reactions/" + emoji + "/@me");
  const reaction = await until("reaction", async () => (await referencing(7, parent.id)).find((event) => event.content === "🎉"));
  await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + parentPost.id + "/reactions/" + emoji + "/@me");
  const unreacted = await until("reaction removal", async () => (await referencing(5, reaction.id)).length > 0);
  result.reaction = { arrived: true, removed: unreacted };

  await rest("PATCH", "/channels/" + CHANNEL + "/messages/" + parentPost.id, { content: label + " parent corrected", allowed_mentions: { parse: [] } });
  const edited = await bridged("edit", (event) => event.content.startsWith(label + " parent corrected"));
  const oldDeleted = await until("edit removes the original", async () => (await referencing(5, parent.id)).some((event) => event.pubkey === parent.pubkey));
  result.edit = { content: edited.content, editOf: edited.tags.find((tag) => tag[0] === "edit")?.[1], parentId: parent.id, oldDeleted };

  await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + replyPost.id);
  result.discordDelete = await until("discord delete", async () => (await referencing(5, reply.id)).some((event) => event.pubkey === reply.pubkey));

  await rest("PUT", "/channels/" + CHANNEL + "/pins/" + parentPost.id);
  const pin = await bridged("pin notice", (event) => event.content.includes("pinned a message") && replyTag(event) === edited.id);
  result.pinNotice = Boolean(pin);
  await rest("DELETE", "/channels/" + CHANNEL + "/pins/" + parentPost.id);

  const thread = await rest("POST", "/channels/" + CHANNEL + "/messages/" + parentPost.id + "/threads", { name: label + " thread", auto_archive_duration: 60 });
  threadId = thread.id;
  result.threadNotice = Boolean(await bridged("thread notice", (event) => event.content.includes("new thread: " + label)));
  await rest("PATCH", "/channels/" + thread.id, { archived: true });
  result.archiveNotice = Boolean(await bridged("archive notice", (event) => event.content.includes("thread archived: " + label)));

  const rootTags = [["e", root, "", "root"]];
  const imageUrl = "https://example.com/" + label + "-zellous.png";
  await publish(42, [...rootTags, ["imeta", "url " + imageUrl, "m image/png"]], "");
  const image = await until("zellous image in discord", async () => (await recent()).find((item) => item.content.includes(imageUrl)));
  discordIds.add(image.id);
  result.zellousImage = image.content;

  const own = await publish(42, [...rootTags, ["e", edited.id, "", "reply"]], label + " zellous reply");
  const answered = await until("zellous reply in discord", async () => (await recent()).find((item) => item.content.includes(label + " zellous reply")));
  discordIds.add(answered.id);
  result.zellousReply = answered.content;

  await publish(42, [...rootTags, ["e", edited.id, "", "reply"], ["edit", own.id, String(own.created_at)]], label + " zellous reply changed");
  await publish(5, [["e", own.id]], "replaced by an edit");
  await until("zellous edit in discord", async () => (await recent()).find((item) => item.id === answered.id && item.content.includes(label + " zellous reply changed") && item.edited_timestamp));
  await sleep(10000);
  const copies = (await recent()).filter((item) => item.content.includes(label + " zellous reply"));
  result.zellousEdit = { same: copies.length === 1 && copies[0].id === answered.id };
  const longText = label + " long " + "lorem ipsum ".repeat(380);
  const long = await publish(42, rootTags, longText);
  const parts = await until("long message split", async () => { const found = (await recent()).filter((item) => item.webhook_id && (item.content.includes(label + " long") || item.content.startsWith("lorem ipsum") || item.content.startsWith("ipsum lorem"))); return found.length >= 3 ? found : null; });
  for (const part of parts) discordIds.add(part.id);
  result.long = { parts: parts.length, maxLength: Math.max(...parts.map((part) => part.content.length)) };

  const react = await publish(7, [["e", long.id], ["k", "42"], ["p", getPublicKey(key)]], "🔥");
  const reactedOn = await until("zellous reaction in discord", async () => (await recent()).find((item) => parts.some((part) => part.id === item.id) && item.reactions?.some((entry) => entry.emoji.name === "🔥")));
  await publish(5, [["e", react.id]], "deleted");
  const cleared = await until("zellous reaction removal", async () => (await recent()).some((item) => item.id === reactedOn.id && !item.reactions?.length));
  result.zellousReaction = { added: true, removed: cleared };

  await publish(5, [["e", long.id]], "deleted");
  result.zellousDelete = await until("zellous delete in discord", async () => !(await recent()).some((item) => parts.some((part) => part.id === item.id)));
  judge(result);
  console.log("FIDELITY_WITNESS_PASS label=" + label + " longParts=" + result.long.parts);
}

async function cleanup() {
  const failures = [];
  if (threadId) await rest("DELETE", "/channels/" + threadId).catch(() => failures.push("thread"));
  for (const item of await recent()) if (item.content?.includes(label) || discordIds.has(item.id) || (item.type === 6 || item.type === 18) && item.timestamp && Date.parse(item.timestamp) / 1000 >= startedAt) {
    await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + item.id).catch(() => failures.push(item.id));
  }
  await sleep(10000);
  for (const id of [...zellousIds]) await publish(5, [["e", id]], "deleted").catch(() => failures.push("zellous " + id.slice(0, 8)));
  const noticeKey = discordMessageKey(config, "discord-notices");
  for (const notice of (await chat()).filter((event) => event.pubkey === getPublicKey(noticeKey) && event.content.includes(label))) await publish(5, [["e", notice.id]], "deleted", noticeKey).catch(() => failures.push("notice"));
  await sleep(5000);
  const mine = (await chat()).filter((event) => event.content.includes(label));
  const removals = mine.length === 0 ? [] : await query({ kinds: [5], "#e": mine.map((event) => event.id), limit: 100 });
  const undeleted = mine.filter((event) => !removals.some((removal) => removal.pubkey === event.pubkey && removal.tags.some((tag) => tag[1] === event.id)));
  if (undeleted.length > 0) process.exitCode = 1;
  const left = (await recent()).filter((item) => item.content?.includes(label) || discordIds.has(item.id));
  console.log("FIDELITY_CLEANUP discordLeft=" + left.length + " zellousUndeleted=" + undeleted.length + " failures=" + failures.length);
  pool.destroy();
  if (left.length > 0) process.exitCode = 1;
}

try { await run(); } catch (error) { console.error("FIDELITY_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { await cleanup(); }
process.exit(process.exitCode ?? 0);
