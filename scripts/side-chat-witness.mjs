import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64");

export function judge(result) {
  assert.ok(result.pickedUp.listed && result.pickedUp.carried, "the new voice channel was not listed and carried on its own");
  assert.ok(result.missing.length === 0, "the bridge lacks permissions in the new voice channel");
  assert.deepEqual([result.fromDiscord.zellous, result.fromDiscord.discord], [1, 1], "a Discord voice chat post is not exactly once on each side");
  assert.deepEqual([result.fromZellous.zellous, result.fromZellous.discord], [1, 1], "a Zellous side chat post is not exactly once on each side");
  assert.ok(result.edit.live === 1 && result.edit.originalRemoved, "a Discord edit did not replace the Zellous copy");
  assert.ok(result.reactions.toZellous && result.reactions.toDiscord, "a reaction did not cross");
  assert.ok(result.deletes.fromDiscord && result.deletes.fromZellous, "a deletion did not cross");
  assert.ok(result.attachments.toZellous && result.attachments.toDiscord, "a picture did not cross in a voice chat");
  assert.ok(result.restricted.notListed && result.restricted.notCarried && result.restricted.discordStayed && result.restricted.zellousStayed, "a restricted voice channel was bridged");
  assert.equal(result.republishedWhileUnchanged, 0, "the channel list was republished with nothing changed");
  assert.equal(result.textInLedger, 0, "message text reached the ledger or the message links");
  assert.ok(result.retired.unlisted && result.retired.counted, "the removed voice channel stayed listed");
}

const good = { attachments: { toZellous: true, toDiscord: true }, restricted: { notListed: true, notCarried: true, discordStayed: true, zellousStayed: true }, republishedWhileUnchanged: 0, pickedUp: { listed: true, carried: true }, missing: [], fromDiscord: { zellous: 1, discord: 1 }, fromZellous: { zellous: 1, discord: 1 }, edit: { live: 1, originalRemoved: true }, reactions: { toZellous: true, toDiscord: true }, deletes: { fromDiscord: true, fromZellous: true }, textInLedger: 0, retired: { unlisted: true, counted: true } };

if (process.argv.includes("--self-test")) {
  judge(good);
  const bad = [{ pickedUp: { listed: false, carried: false } }, { missing: ["CONNECT"] }, { fromDiscord: { zellous: 2, discord: 1 } }, { fromDiscord: { zellous: 0, discord: 1 } }, { fromZellous: { zellous: 1, discord: 2 } }, { fromZellous: { zellous: 2, discord: 1 } }, { edit: { live: 2, originalRemoved: false } }, { reactions: { toZellous: true, toDiscord: false } }, { deletes: { fromDiscord: false, fromZellous: true } }, { textInLedger: 1 }, { republishedWhileUnchanged: 1 }, { attachments: { toZellous: true, toDiscord: false } }, { restricted: { notListed: false, notCarried: true, discordStayed: true, zellousStayed: true } }, { restricted: { notListed: true, notCarried: true, discordStayed: true, zellousStayed: false } }, { retired: { unlisted: false, counted: false } }];
  for (const change of bad) assert.throws(() => judge({ ...good, ...change }));
  console.log("SIDE_CHAT_WITNESS_SELF_TEST_PASS cases=" + (bad.length + 1));
  process.exit(0);
}

const { SimplePool, verifyEvent } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot } = await import("../dist/live/source.js");
const { readListedState } = await import("../dist/live/bridge-list.js");
const { readSideChats } = await import("../dist/live/carry-access.js");
const { discordIdOf } = await import("../dist/live/carry.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const guild = config.discordGuildId;
const serverId = resolveServerId(config, ownerHex(config));
const label = "zdbtest-" + randomBytes(4).toString("hex");
const key = generateSecretKey();
const pool = new SimplePool();
const startedAt = Math.floor(Date.now() / 1000) - 5;
const mine = [];
let channel = null;
let hidden = null;
let root = "";

const health = async () => (await fetch("http://127.0.0.1:" + (process.env.HEALTH_PORT || "8789") + "/health", { signal: AbortSignal.timeout(10000) })).json();
async function query(filter) {
  const events = await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])]);
  return events.filter((event) => verifyEvent(event));
}
async function until(name, probe, ms = 90000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) { console.log("SIDE_CHAT_OK " + name); return value; }
    if (Date.now() > deadline) throw new Error("timed out waiting for " + name);
    await sleep(2500);
  }
}
async function publish(kind, tags, content) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.some((entry) => entry.status === "fulfilled"), "no relay accepted a test event");
  if (kind !== 5) mine.push(event.id);
  return event;
}
const chat = () => query({ kinds: [42], "#e": [root], since: startedAt, limit: 100 });
const removed = async (event) => (await query({ kinds: [5], "#e": [event.id], limit: 20 })).some((removal) => removal.pubkey === event.pubkey);
const posts = () => rest("GET", "/channels/" + channel + "/messages?limit=50");
const listed = async (id = channel) => (await readListedState(config, serverId)).channels.some((entry) => discordIdOf(entry.id) === id);
const counts = async (text) => {
  await sleep(12000);
  return { zellous: (await chat()).filter((event) => event.content.includes(text)).length, discord: (await posts()).filter((item) => item.content.includes(text)).length };
};

async function run() {
  const result = {};
  const before = (await health()).sideChats;
  assert.ok(before, "the live service reports no sideChats; it is older than this check");
  const quietFrom = (await health()).channelList;
  await sleep(75000);
  const quietTo = (await health()).channelList;
  result.republishedWhileUnchanged = quietTo.publications - quietFrom.publications;
  assert.ok(quietTo.checks > quietFrom.checks, "the channel list was not checked in the quiet minute");
  const created = await rest("POST", "/guilds/" + guild + "/channels", { name: label, type: 2 });
  channel = created.id;
  root = channelRoot(serverId, channel);
  await until("new voice channel listed", listed, 150000);
  const after = await until("new voice channel carried", async () => { const now = await health(); return now.sideChats.carried === before.carried + 1 && !now.carry.notCarried.some((item) => discordIdOf(item.id) === channel) ? now : null; }, 150000);
  result.pickedUp = { listed: true, carried: Boolean(after) };
  const permissions = await readSideChats(config, (id) => id === channel);
  result.missing = [...permissions.cannotCarry, ...permissions.reduced].flatMap((item) => item.missing);
  await sleep(10000);

  const fromDiscord = await rest("POST", "/channels/" + channel + "/messages", { content: label + " from discord", allowed_mentions: { parse: [] } });
  const copy = await until("discord post in zellous", async () => (await chat()).find((event) => event.content.includes(label + " from discord")));
  result.fromDiscord = await counts(label + " from discord");

  const own = await publish(42, [["e", root, "", "root"]], label + " from zellous");
  const arrived = await until("zellous post in discord", async () => (await posts()).find((item) => item.content.includes(label + " from zellous")));
  result.fromZellous = await counts(label + " from zellous");

  await rest("PUT", "/channels/" + channel + "/messages/" + fromDiscord.id + "/reactions/" + encodeURIComponent("🎉") + "/@me");
  await until("discord reaction in zellous", async () => (await query({ kinds: [7], "#e": [copy.id], limit: 20 })).find((event) => event.content === "🎉"));
  await publish(7, [["e", own.id], ["k", "42"], ["p", getPublicKey(key)]], "🔥");
  await until("zellous reaction in discord", async () => (await posts()).find((item) => item.id === arrived.id && item.reactions?.some((entry) => entry.emoji.name === "🔥")));
  result.reactions = { toZellous: true, toDiscord: true };

  const picture = label + ".png";
  const form = new FormData();
  form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [] } }));
  form.append("files[0]", new Blob([PNG], { type: "image/png" }), picture);
  const uploaded = await fetch("https://discord.com/api/v10/channels/" + channel + "/messages", { method: "POST", headers: { Authorization: "Bot " + config.discordToken.reveal() }, body: form, signal: AbortSignal.timeout(15000) });
  assert.ok(uploaded.ok, "attachment upload failed with " + uploaded.status);
  const attachment = await until("discord picture in zellous", async () => (await chat()).find((event) => event.content.includes(picture)));
  const imageUrl = "https://example.com/" + label + "-zellous.png";
  await publish(42, [["e", root, "", "root"], ["imeta", "url " + imageUrl, "m image/png"]], "");
  await until("zellous picture in discord", async () => (await posts()).find((item) => item.content.includes(imageUrl)));
  result.attachments = { toZellous: attachment.tags.some((tag) => tag[0] === "imeta") && attachment.content.startsWith("https://"), toDiscord: true };

  await rest("PATCH", "/channels/" + channel + "/messages/" + fromDiscord.id, { content: label + " from discord, corrected", allowed_mentions: { parse: [] } });
  const edited = await until("discord edit in zellous", async () => (await chat()).find((event) => event.content.includes(label + " from discord, corrected")));
  const originalRemoved = await until("original removed", () => removed(copy));
  const stillThere = [];
  for (const event of (await chat()).filter((item) => item.content.includes(label + " from discord"))) if (!(await removed(event))) stillThere.push(event);
  result.edit = { live: stillThere.length, originalRemoved };

  await rest("DELETE", "/channels/" + channel + "/messages/" + fromDiscord.id);
  const goneFromZellous = await until("discord delete in zellous", () => removed(edited));
  await publish(5, [["e", own.id]], "deleted");
  const goneFromDiscord = await until("zellous delete in discord", async () => !(await posts()).some((item) => item.id === arrived.id));
  result.deletes = { fromDiscord: goneFromZellous, fromZellous: goneFromDiscord };
  result.textInLedger = ["bridge-ledger.jsonl", "message-links.json"].filter((name) => readFileSync(join(config.bridgeStateDir, name), "utf8").includes(label + " from")).length;

  const secret = await rest("POST", "/guilds/" + guild + "/channels", { name: label + "-r", type: 2, permission_overwrites: [{ id: guild, type: 0, allow: "0", deny: String(1n << 10n) }] });
  hidden = secret.id;
  const hiddenRoot = channelRoot(serverId, hidden);
  await until("restricted voice channel closed", async () => (await health()).carry.notCarried.some((item) => discordIdOf(item.id) === hidden), 150000);
  await rest("POST", "/channels/" + hidden + "/messages", { content: label + " restricted from discord", allowed_mentions: { parse: [] } });
  const toHidden = await publish(42, [["e", hiddenRoot, "", "root"]], label + " restricted from zellous");
  await sleep(25000);
  const seen = await query({ kinds: [42], "#e": [hiddenRoot], since: startedAt, limit: 50 });
  const hiddenPosts = await rest("GET", "/channels/" + hidden + "/messages?limit=20");
  result.restricted = {
    notListed: !(await listed(hidden)),
    notCarried: true,
    discordStayed: !(await chat()).some((event) => event.content.includes(label + " restricted from discord")) && !seen.some((event) => event.content.includes("restricted from discord")),
    zellousStayed: !hiddenPosts.some((item) => item.content.includes(label + " restricted from zellous")) && toHidden.id !== ""
  };
  await rest("DELETE", "/channels/" + hidden);
  hidden = null;

  await rest("DELETE", "/channels/" + channel);
  const deleted = channel;
  const unlisted = await until("removed voice channel unlisted", async () => !(await listed()), 150000);
  const counted = await until("removed voice channel not counted", async () => (await health()).sideChats.voiceChannels === before.voiceChannels, 150000);
  channel = null;
  result.retired = { unlisted, counted };
  console.log("SIDE_CHAT_RESULT " + JSON.stringify(result));
  judge(result);
  console.log("SIDE_CHAT_WITNESS_PASS label=" + label + " channel=" + deleted);
}

async function cleanup() {
  const failures = [];
  if (channel) await rest("DELETE", "/channels/" + channel).catch(() => failures.push("channel"));
  if (hidden) await rest("DELETE", "/channels/" + hidden).catch(() => failures.push("hidden channel"));
  for (const id of mine) await publish(5, [["e", id]], "deleted").catch(() => failures.push("zellous " + id.slice(0, 8)));
  const left = (await rest("GET", "/guilds/" + guild + "/channels")).filter((item) => item.name === label || item.name === label + "-r").length;
  console.log("SIDE_CHAT_CLEANUP channelsLeft=" + left + " failures=" + failures.length);
  if (left > 0 || failures.length > 0) process.exitCode = 1;
  pool.destroy();
}

try { await run(); } catch (error) { console.error("SIDE_CHAT_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { await cleanup(); }
process.exit(process.exitCode ?? 0);
