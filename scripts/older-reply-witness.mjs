import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const replyTag = (event) => event.tags.find((tag) => tag[0] === "e" && tag[3] === "reply")?.[1];
const quoteLine = (content) => String(content).split("\n")[0];

function judge(result) {
  assert.ok(result.heldNoText, "the pair's link still held text on disk, so nothing older was exercised");
  assert.ok(result.restarted, "the service did not restart between the pair and the reply");
  for (const side of ["discordParent", "zellousParent"]) {
    const { line, parentText, jump } = result[side];
    assert.ok(line.startsWith("-# ") && line.includes("replying to") && line.includes(parentText), side + ": the quoted line does not carry the parent's words: " + line);
    assert.ok(!line.includes("an earlier message") && !/replying to \**\[/.test(line) && line.includes(jump), side + ": the quoted line lost the name, kept a prefix or lost the jump link: " + line);
  }
  assert.equal(result.discordReply.replyTo, result.discordReply.parentId, "a Discord reply to the older pair is not threaded in Zellous");
}

const good = { heldNoText: true, restarted: true, discordParent: { line: "-# replying to Bot: old words <url>", parentText: "old words", jump: "<url>" }, zellousParent: { line: "-# replying to Guest: new words <url>", parentText: "new words", jump: "<url>" }, discordReply: { replyTo: "z", parentId: "z" } };

if (process.argv.includes("--self-test")) {
  judge(good);
  for (const bad of [{ heldNoText: false }, { restarted: false }, { discordParent: { ...good.discordParent, line: "-# replying to an earlier message: <url>" } }, { zellousParent: { ...good.zellousParent, line: "-# replying to Guest: [Guest] new words <url>", parentText: "other" } }, { discordReply: { replyTo: undefined, parentId: "z" } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("OLDER_REPLY_SELF_TEST_PASS cases=5");
  process.exit(0);
}

const phase = process.argv[2];
assert.ok(["pair", "reply", "cleanup"].includes(phase), "usage: older-reply-witness pair|reply|cleanup");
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
const statePath = join(config.bridgeStateDir, "older-reply-witness.json");
const starts = () => Number(JSON.parse(readFileSync(join(config.bridgeStateDir, "restart-count.json"), "utf8")).count);
if (phase === "pair") assert.ok(!existsSync(statePath), "an earlier pair is still recorded: run the cleanup phase");
const state = phase === "pair" ? { label: "zdbtest-" + randomBytes(4).toString("hex"), secret: Buffer.from(generateSecretKey()).toString("hex"), startedAt: Math.floor(Date.now() / 1000) - 5, discordIds: [], zellousIds: [] } : JSON.parse(readFileSync(statePath, "utf8"));
const key = Uint8Array.from(Buffer.from(state.secret, "hex"));
const label = state.label;
const pool = new SimplePool();
const save = () => writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });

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

const chat = () => query({ kinds: [42], "#e": [root], since: state.startedAt, limit: 100 });
const bridged = (name, match) => until(name, async () => (await chat()).find(match));
const referencing = (kind, id) => query({ kinds: [kind], "#e": [id], limit: 20 });
const recent = async () => await rest("GET", "/channels/" + CHANNEL + "/messages?limit=50");
const message = async (body) => { const created = await rest("POST", "/channels/" + CHANNEL + "/messages", { allowed_mentions: { parse: [] }, ...body }); state.discordIds.push(created.id); save(); return created; };

async function publish(kind, tags, content, signer = key) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, signer);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.some((entry) => entry.status === "fulfilled"), "no relay accepted a test event");
  if (kind !== 5) { state.zellousIds.push(event.id); save(); }
  return event;
}


const seenInDiscord = (name, text) => until(name, async () => (await recent()).find((item) => item.content.includes(text)));
const keep = (item) => { state.discordIds.push(item.id); save(); return item; };

async function pair() {
  save();
  const parent = await message({ content: label + " older discord parent" });
  const copy = await bridged("discord parent in zellous", (event) => event.content.startsWith(label + " older discord parent"));
  const own = await publish(42, [["e", root, "", "root"]], label + " older zellous parent");
  const mirrored = keep(await seenInDiscord("zellous parent in discord", label + " older zellous parent"));
  Object.assign(state, { starts: starts(), discordParent: { discordId: parent.id, zellousId: copy.id }, zellousParent: { discordId: mirrored.id, zellousId: own.id } });
  save();
  console.log("OLDER_REPLY_PAIRED label=" + label);
}

async function reply() {
  const links = JSON.parse(readFileSync(join(config.bridgeStateDir, "message-links.json"), "utf8")).messages;
  const mine = [state.discordParent, state.zellousParent].map((side) => links.find((link) => link.zellousId === side.zellousId));
  const result = { heldNoText: mine.every((link) => link && link.text === undefined && link.name === undefined), restarted: starts() > state.starts };
  for (const [side, words] of [["discordParent", "older discord parent"], ["zellousParent", "older zellous parent"]]) {
    await publish(42, [["e", root, "", "root"], ["e", state[side].zellousId, "", "reply"]], label + " answer to " + side);
    const answered = keep(await seenInDiscord("zellous answer to " + side, label + " answer to " + side));
    result[side] = { line: quoteLine(answered.content), parentText: label + " " + words, jump: "/" + CHANNEL + "/" + state[side].discordId };
  }
  await message({ content: label + " discord answer", message_reference: { message_id: state.zellousParent.discordId } });
  const threaded = await bridged("discord answer in zellous", (event) => event.content.endsWith(label + " discord answer"));
  result.discordReply = { replyTo: replyTag(threaded), parentId: state.zellousParent.zellousId, firstLine: quoteLine(threaded.content) };
  console.log("OLDER_REPLY_SEEN " + JSON.stringify(result));
  judge(result);
  console.log("OLDER_REPLY_PASS label=" + label);
}

async function cleanup() {
  const failures = [];
  for (const item of await recent()) if (item.content?.includes(label) || state.discordIds.includes(item.id)) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + item.id).catch(() => failures.push(item.id));
  await sleep(10000);
  for (const id of [...state.zellousIds]) await publish(5, [["e", id]], "deleted").catch(() => failures.push("zellous " + id.slice(0, 8)));
  await sleep(8000);
  const posted = (await chat()).filter((event) => event.content.includes(label));
  const removals = posted.length === 0 ? [] : await query({ kinds: [5], "#e": posted.map((event) => event.id), limit: 100 });
  const undeleted = posted.filter((event) => !removals.some((removal) => removal.pubkey === event.pubkey && removal.tags.some((tag) => tag[1] === event.id)));
  const left = (await recent()).filter((item) => item.content?.includes(label));
  console.log("OLDER_REPLY_CLEANUP discordLeft=" + left.length + " zellousUndeleted=" + undeleted.length + " failures=" + failures.length);
  if (left.length === 0 && undeleted.length === 0) rmSync(statePath, { force: true });
  else process.exitCode = 1;
}

try {
  if (phase === "pair") await pair();
  else if (phase === "reply") { try { await reply(); } finally { await cleanup(); } }
  else await cleanup();
} catch (error) { console.error("OLDER_REPLY_FAIL " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { pool.destroy(); }
process.exit(process.exitCode ?? 0);
