import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const SETTLE_MS = 45000;

export function judgeCarry(cases) {
  const wrong = [];
  for (const item of cases) {
    if (item.discord !== item.wantDiscord) wrong.push(item.name + " carried " + String(item.discord) + " copies on Discord, wanted " + String(item.wantDiscord));
    if (item.zellous !== item.wantZellous) wrong.push(item.name + " carried " + String(item.zellous) + " copies on Zellous, wanted " + String(item.wantZellous));
    if (item.repeated.length > 0) wrong.push(item.name + " repeated identical Discord content " + item.repeated.join(","));
  }
  return wrong;
}

export function repeats(contents) {
  const seen = new Map();
  for (const text of contents) seen.set(text, (seen.get(text) ?? 0) + 1);
  return [...seen].filter(([, count]) => count > 1).map(([text]) => text.slice(0, 24) + " x" + String(seen.get(text)));
}

if (process.argv.includes("--self-test")) {
  const good = { name: "a", discord: 1, wantDiscord: 1, zellous: 1, wantZellous: 1, repeated: [] };
  assert.deepEqual(judgeCarry([good]), []);
  assert.match(judgeCarry([{ ...good, discord: 2 }])[0], /a carried 2 copies on Discord, wanted 1/);
  assert.match(judgeCarry([{ ...good, zellous: 0 }])[0], /0 copies on Zellous/);
  assert.match(judgeCarry([{ ...good, repeated: ["x x2"] }])[0], /repeated identical/);
  assert.deepEqual(repeats(["a", "b", "a"]), ["a x2"]);
  assert.deepEqual(repeats(["a", "b"]), []);
  console.log("CARRY_COUNT_SELF_TEST_PASS cases=6");
  process.exit(0);
}

const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot } = await import("../dist/live/source.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const serverId = resolveServerId(config, ownerHex(config));
const root = channelRoot(serverId, CHANNEL);
const label = "zdbcarry-" + randomBytes(4).toString("hex");
const key = generateSecretKey();
const pool = new SimplePool();
const startedAt = Math.floor(Date.now() / 1000) - 5;
const discordIds = new Set();
const zellousIds = [];
const rootTags = [["e", root, "", "root"]];

async function query(filter) {
  const events = await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])]);
  return events.filter((event) => verifyEvent(event));
}

async function publish(kind, tags, content) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.some((entry) => entry.status === "fulfilled"), "no relay accepted a test event");
  if (kind !== 5) zellousIds.push(event.id);
  return event;
}

const recent = async () => await rest("GET", "/channels/" + CHANNEL + "/messages?limit=100");
const post = async (body) => { const created = await rest("POST", "/channels/" + CHANNEL + "/messages", { allowed_mentions: { parse: [] }, ...body }); discordIds.add(created.id); return created; };

async function run() {
  const names = [];
  const want = (name, token, wantDiscord, wantZellous) => names.push({ name, token, wantDiscord, wantZellous });
  const dPlain = label + "-d-plain";
  const dReply = label + "-d-reply";
  const dEdit = label + "-d-edit-old";
  const dEdited = label + "-d-edit-new";
  const dBurst = [1, 2, 3, 4, 5].map((n) => label + "-d-burst" + String(n));
  const zPlain = label + "-z-plain";
  const zReply = label + "-z-reply";
  const zBurst = [1, 2, 3, 4, 5].map((n) => label + "-z-burst" + String(n));
  const zLong = label + "-z-long";
  const dLink = label + "-d-link";
  const zLink = label + "-z-link";
  const zImage = label + "-z-image.png";
  const dFile = label + "-d-file.png";
  const zMultiline = label + "-z-multi";
  const dMultiline = label + "-d-multi";
  const first = await post({ content: dPlain });
  await post({ content: dReply, message_reference: { message_id: first.id } });
  const old = await post({ content: dEdit });
  await Promise.all(dBurst.map((text) => post({ content: text })));
  await publish(42, rootTags, zPlain);
  await post({ content: "https://example.com/" + dLink + " " + dLink });
  await publish(42, rootTags, "https://example.com/" + zLink + " " + zLink);
  await publish(42, [...rootTags, ["imeta", "url https://example.com/" + zImage, "m image/png"]], "");
  await post({ content: dMultiline + "\nsecond line\n> quoted\n**bold** <@1> :tada:" });
  await publish(42, rootTags, zMultiline + "\nsecond line\n> quoted\n**bold**");
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [] } }));
  form.append("files[0]", new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64")], { type: "image/png" }), dFile);
  const uploaded = await fetch("https://discord.com/api/v10/channels/" + CHANNEL + "/messages", { method: "POST", headers: { Authorization: "Bot " + config.discordToken.reveal() }, body: form, signal: AbortSignal.timeout(15000) });
  assert.ok(uploaded.ok, "upload failed " + String(uploaded.status));
  discordIds.add((await uploaded.json()).id);
  const zFirst = (await publish(42, rootTags, label + "-z-rparent")).id;
  await publish(42, [...rootTags, ["e", zFirst, "", "reply"]], zReply);
  await Promise.all(zBurst.map((text) => publish(42, rootTags, text)));
  await publish(42, rootTags, zLong + " " + "lorem ipsum ".repeat(380));
  await sleep(15000);
  await rest("PATCH", "/channels/" + CHANNEL + "/messages/" + old.id, { content: dEdited, allowed_mentions: { parse: [] } });
  want("discord plain", dPlain, 1, 1);
  want("discord reply", dReply, 1, 1);
  want("discord edit", dEdited, 1, 1);
  for (const text of dBurst) want("discord burst " + text.slice(-6), text, 1, 1);
  want("zellous plain", zPlain, 1, 1);
  want("discord link", dLink, 1, 1);
  want("zellous link", zLink, 1, 1);
  want("zellous image", zImage, 1, 1);
  want("discord multiline", dMultiline, 1, 1);
  want("zellous multiline", zMultiline, 1, 1);
  want("discord file", dFile, 1, 1);
  want("zellous reply", zReply, 1, 1);
  for (const text of zBurst) want("zellous burst " + text.slice(-6), text, 1, 1);
  await sleep(SETTLE_MS);
  const cases = [];
  const settle = async (round) => {
    const messages = await recent();
    const events = (await query({ kinds: [42], "#e": [root], since: startedAt, limit: 500 })).filter((event, at, all) => all.findIndex((other) => other.id === event.id) === at);
    const removed = new Set((await query({ kinds: [5], since: startedAt, limit: 500 })).flatMap((event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1])));
    const live = events.filter((event) => !removed.has(event.id));
    const mine = messages.filter((item) => String(item.content ?? "").includes(label) || (item.attachments ?? []).some((file) => String(file.filename).includes(label)));
    const longParts = mine.filter((item) => item.content.includes(zLong) || item.content.startsWith("lorem ipsum") || item.content.startsWith("ipsum lorem")).length;
    const rows = names.map((item) => ({ name: item.name, discord: mine.filter((entry) => entry.content.includes(item.token) || (entry.attachments ?? []).some((file) => String(file.filename).includes(item.token))).length, wantDiscord: item.wantDiscord, zellous: live.filter((event) => event.content.includes(item.token) || event.tags.some((tag) => tag.some((part) => String(part).includes(item.token)))).length, wantZellous: item.wantZellous, repeated: [] }));
    const repeated = repeats(mine.map((item) => item.content));
    rows.push({ name: "any repeated content", discord: 0, wantDiscord: 0, zellous: 0, wantZellous: 0, repeated });
    console.log("CARRY_ROUND " + String(round) + " discordCopies=" + String(mine.length) + " zellousLive=" + String(live.filter((event) => event.content.includes(label)).length) + " longParts=" + String(longParts));
    cases.push(...rows);
    return rows;
  };
  const one = await settle(1);
  await sleep(60000);
  const two = await settle(2);
  const wrong = [...judgeCarry(one).map((text) => "round 1: " + text), ...judgeCarry(two).map((text) => "round 2: " + text)];
  for (const text of wrong) console.log("CARRY_TWICE " + text);
  assert.equal(wrong.length, 0, "a message was carried twice or not at all");
  console.log("CARRY_COUNT_PASS label=" + label + " cases=" + String(names.length));
}

async function cleanup() {
  const failures = [];
  for (const item of await recent()) if (String(item.content ?? "").includes(label) || discordIds.has(item.id) || (item.attachments ?? []).some((file) => String(file.filename).includes(label))) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + item.id).catch(() => failures.push(item.id));
  await sleep(8000);
  for (const id of zellousIds) await publish(5, [["e", id]], "deleted").catch(() => failures.push("zellous " + id.slice(0, 8)));
  const left = (await recent()).filter((item) => String(item.content ?? "").includes(label) || discordIds.has(item.id));
  console.log("CARRY_CLEANUP discordLeft=" + String(left.length) + " failures=" + String(failures.length));
  if (left.length > 0 || failures.length > 0) process.exitCode = 1;
  pool.destroy();
}

try { await run(); } catch (error) { console.error("CARRY_COUNT_FAIL " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { await cleanup(); }
process.exit(process.exitCode ?? 0);
