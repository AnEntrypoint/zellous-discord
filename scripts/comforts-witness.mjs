import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testChannelId } from "./lib/test-channel.mjs";

const TEXT_CHANNEL = testChannelId();

function judge(result) {
  assert.equal(result.presence, "3:Zellous, /sb help", "Discord does not report the bot as watching Zellous");
  assert.ok(result.statusLogged && result.statusCleared, "the voice channel status was not set and cleared on the guild");
  assert.equal(result.notices.length, 2, "expected exactly one failure notice and one recovery notice");
  assert.ok(/having trouble/.test(result.notices[0]) && /working again/.test(result.notices[1]), "notices are wrong or out of order");
  assert.ok(result.welcomePinned && result.welcomePosts === 1, "the welcome was not pinned exactly once");
  assert.ok(result.customMapped >= 0 && result.zellousLeaks === 0, "a notice or welcome crossed to Zellous");
  assert.ok(result.failureMarked, "a failed bridging did not put the warning mark on the author message");
  assert.ok(result.failureExplained && result.failureCleared, "the Discord failure notice did not say what to do or was not cleared after a retry");
  assert.ok(result.zellousFailureMarked && result.zellousFailureExplained, "a real failed delivery to Discord did not tell the Zellous author what to do");
  assert.equal(result.left, 0, "test messages were left behind");
}

const good = { presence: "3:Zellous, /sb help", statusLogged: true, statusCleared: true, notices: ["having trouble", "working again"], welcomePinned: true, welcomePosts: 1, customMapped: 0, zellousLeaks: 0, failureMarked: true, failureExplained: true, failureCleared: true, zellousFailureMarked: true, zellousFailureExplained: true, left: 0 };

if (process.argv.includes("--self-test")) {
  judge(good);
  for (const bad of [{ failureMarked: false }, { failureExplained: false }, { failureCleared: false }, { zellousFailureExplained: false }, { presence: "" }, { statusCleared: false }, { notices: ["having trouble"] }, { welcomePosts: 2 }, { zellousLeaks: 1 }, { left: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("COMFORTS_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { Client, GatewayIntentBits } = await import("discord.js");
const { SimplePool } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot } = await import("../dist/live/source.js");
const { VoiceFeedback, voiceStatusText } = await import("../dist/voice/feedback.js");
const { Welcome, WELCOME_TEXT } = await import("../dist/live/welcome.js");
const { customStatusText } = await import("../dist/mappers.js");
const { DiscordAdapter } = await import("../dist/adapters/discord.js");
const { BridgeEchoStore } = await import("../dist/sync/echo.js");
const { MessageLinks } = await import("../dist/live/links.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");
const { finalizeEvent, generateSecretKey } = await import("nostr-tools/pure");
const { MappingStore } = await import("../dist/mapping.js");
const { Ledger } = await import("../dist/ledger.js");
const { discordMessageKey } = await import("../dist/live/source.js");
const { bridgeSecretKey } = await import("../dist/identity.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { DISCORD_SEND_FAILED, ZELLOUS_SEND_FAILED } = await import("../dist/live/failure.js");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const label = "zdbtest-" + randomBytes(4).toString("hex");
const startedAt = Math.floor(Date.now() / 1000) - 5;
const dir = mkdtempSync(join(tmpdir(), "zdb-comforts-"));
const made = [];
let voiceChannel = "";

const post = async (channelId, content) => { const created = await rest("POST", "/channels/" + channelId + "/messages", { content: label + " (test, removed in a minute) " + content, nonce: "zdb-note-" + randomBytes(6).toString("hex"), allowed_mentions: { parse: [] } }); made.push([channelId, created.id]); return created.id; };

async function presence() {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers, GatewayIntentBits.GuildPresences] });
  try {
    await client.login(config.discordToken.reveal());
    for (let attempt = 0; attempt < 60 && !client.isReady(); attempt += 1) await sleep(500);
    const guild = await client.guilds.fetch(config.discordGuildId);
    const members = await guild.members.fetch({ withPresences: true });
    const mine = members.get(client.user.id)?.presence?.activities ?? [];
    const watching = mine.find((activity) => activity.type === 3);
    const customs = [...members.values()].map((member) => customStatusText(member.presence?.activities)).filter(Boolean);
    return { presence: watching ? "3:" + watching.name : "", customMapped: customs.length };
  } finally { await client.destroy(); }
}

async function status() {
  const channels = await rest("GET", "/guilds/" + config.discordGuildId + "/channels");
  voiceChannel = channels.filter((channel) => channel.type === 2).sort((a, b) => a.position - b.position)[0].id;
  const wanted = label + " " + voiceStatusText(0);
  await rest("PUT", "/channels/" + voiceChannel + "/voice-status", { status: wanted });
  await sleep(4000);
  await rest("PUT", "/channels/" + voiceChannel + "/voice-status", { status: "" });
  await sleep(4000);
  const set = await rest("GET", "/guilds/" + config.discordGuildId + "/audit-logs?action_type=192&limit=10");
  const cleared = await rest("GET", "/guilds/" + config.discordGuildId + "/audit-logs?action_type=193&limit=10");
  return { statusLogged: set.audit_log_entries.some((entry) => entry.target_id === voiceChannel && entry.options?.status === wanted), statusCleared: cleared.audit_log_entries.some((entry) => entry.target_id === voiceChannel) };
}

async function notices() {
  let clock = 0;
  const seen = [];
  const feedback = new VoiceFeedback({ setStatus: async () => undefined, notify: async (channelId, text) => { seen.push(text); await post(channelId, text); }, chime: () => { throw new Error("the witness never plays audio"); } }, { status: false, notices: true, chime: () => false, now: () => clock });
  const state = (healthy) => [{ channelId: voiceChannel, discordHumans: 1, zellousListeners: 0, joined: true, healthy }];
  for (const [at, healthy] of [[0, false], [16000, false], [40000, false], [41000, true], [47000, true]]) { clock = 1000000 + at; await feedback.tick(state(healthy)); }
  return { notices: seen };
}

async function welcome() {
  const actions = { post: (channelId, text) => post(channelId, text), pin: async (channelId, messageId) => { await rest("PUT", "/channels/" + channelId + "/pins/" + messageId); } };
  const path = join(dir, "welcome.json");
  const first = new Welcome(path, actions, () => undefined, WELCOME_TEXT);
  await first.ensure(TEXT_CHANNEL);
  const second = new Welcome(path, actions, () => undefined, WELCOME_TEXT);
  await second.ensure(TEXT_CHANNEL);
  const pins = await rest("GET", "/channels/" + TEXT_CHANNEL + "/pins");
  return { welcomePinned: pins.some((message) => message.content.includes(label)), welcomePosts: first.posted + second.posted };
}

async function failureMark() {
  const links = new MessageLinks(null);
  const adapter = new DiscordAdapter(config, { info: () => undefined, warn: () => undefined, error: () => undefined, child: () => undefined }, {}, new BridgeEchoStore(dir), links);
  const id = await post(TEXT_CHANNEL, "a bridging failure mark follows");
  await adapter.reportFailure({ payload: { message: { discordId: id, roomId: "room-" + TEXT_CHANNEL } } });
  await sleep(2000);
  const message = await rest("GET", "/channels/" + TEXT_CHANNEL + "/messages/" + id);
  const notice = (await rest("GET", "/channels/" + TEXT_CHANNEL + "/messages?limit=10")).find((item) => item.content === DISCORD_SEND_FAILED && item.message_reference?.message_id === id);
  if (notice) made.push([TEXT_CHANNEL, notice.id]);
  links.add({ zellousId: "retried", discordIds: [id], channelId: TEXT_CHANNEL, origin: "discord", authorPubkey: "", discordUserId: null, name: "", text: "", createdAt: Date.now() });
  await adapter.settleFailure(id);
  await sleep(2000);
  const after = await rest("GET", "/channels/" + TEXT_CHANNEL + "/messages?limit=10");
  const cleared = Boolean(notice) && !after.some((item) => item.id === notice.id) && !after.find((item) => item.id === id)?.reactions?.length;
  return { failureMarked: Boolean(message.reactions?.some((entry) => entry.me && entry.emoji.name.startsWith("\u26a0"))), failureExplained: Boolean(notice), failureCleared: cleared };
}

async function zellousFailure() {
  const live = new Set((await rest("GET", "/guilds/" + config.discordGuildId + "/channels")).map((channel) => channel.id));
  const gone = new MappingStore(new Ledger(join(config.bridgeStateDir, "bridge-ledger.jsonl"))).allRooms().find((room) => room.type === "text" && /^[0-9]{17,20}$/.test(String(room.discordId ?? "")) && !live.has(room.discordId));
  assert.ok(gone, "no mapped room without a Discord channel to fail against");
  const serverId = resolveServerId(config, ownerHex(config));
  const root = channelRoot(serverId, gone.discordId);
  const pool = new SimplePool();
  const key = generateSecretKey();
  const send = async (kind, tags, content, signer) => { const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, signer); await acquireRelayBudget(config, 1); await Promise.any(pool.publish(config.nostrRelays, event)); return event; };
  const mine = await send(42, [["e", root, "", "root"]], label + " to a channel that is gone", key);
  const find = async (filter) => await pool.querySync(config.nostrRelays, filter, { maxWait: 6000 });
  let marks = [];
  let notes = [];
  for (let attempt = 0; attempt < 12 && !(marks.length && notes.length); attempt += 1) {
    await sleep(3000);
    marks = (await find({ kinds: [7], "#e": [mine.id] })).filter((event) => event.content.startsWith("\u26a0"));
    notes = (await find({ kinds: [42], "#e": [mine.id] })).filter((event) => event.content === ZELLOUS_SEND_FAILED);
  }
  await send(5, [["e", mine.id]], "deleted", key).catch(() => undefined);
  for (const note of notes) await send(5, [["e", note.id]], "deleted", discordMessageKey(config, "discord-notices")).catch(() => undefined);
  for (const mark of marks) await send(5, [["e", mark.id]], "deleted", bridgeSecretKey(config)).catch(() => undefined);
  pool.destroy();
  return { zellousFailureMarked: marks.length > 0, zellousFailureExplained: notes.length === 1 };
}

async function leaks() {
  await sleep(12000);
  const pool = new SimplePool();
  const serverId = resolveServerId(config, ownerHex(config));
  let found = 0;
  for (const channel of [TEXT_CHANNEL, voiceChannel]) found += (await pool.querySync(config.nostrRelays, { kinds: [42], "#e": [channelRoot(serverId, channel)], since: startedAt, limit: 50 }, { maxWait: 8000 })).filter((event) => event.content.includes(label)).length;
  pool.destroy();
  return found;
}

async function cleanup() {
  for (const [channelId, id] of made) {
    await rest("DELETE", "/channels/" + channelId + "/pins/" + id).catch(() => undefined);
    await rest("DELETE", "/channels/" + channelId + "/messages/" + id).catch(() => undefined);
  }
  const recent = await rest("GET", "/channels/" + TEXT_CHANNEL + "/messages?limit=30");
  for (const message of recent.filter((item) => item.type === 6 && Date.parse(item.timestamp) / 1000 >= startedAt)) await rest("DELETE", "/channels/" + TEXT_CHANNEL + "/messages/" + message.id).catch(() => undefined);
  if (voiceChannel) await rest("PUT", "/channels/" + voiceChannel + "/voice-status", { status: "" }).catch(() => undefined);
  await sleep(3000);
  let left = 0;
  for (const channel of [TEXT_CHANNEL, voiceChannel].filter(Boolean)) left += (await rest("GET", "/channels/" + channel + "/messages?limit=30")).filter((item) => item.content.includes(label)).length;
  rmSync(dir, { recursive: true, force: true });
  return left;
}

let result = {};
try {
  result = { ...await presence(), ...await status(), ...await notices(), ...await welcome(), ...await failureMark(), ...await zellousFailure() };
  result.zellousLeaks = await leaks();
} catch (error) {
  console.error("COMFORTS_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
result.left = await cleanup();
console.log("COMFORTS_EVIDENCE " + JSON.stringify({ ...result, notices: result.notices?.length }));
if (!process.exitCode) { judge(result); console.log("COMFORTS_WITNESS_PASS label=" + label); }
console.log("COMFORTS_CLEANUP discordLeft=" + result.left);
process.exit(process.exitCode ?? 0);
