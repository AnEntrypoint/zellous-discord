import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const SLOW_MS = 4000;
const WAIT_MS = 45000;
const TYPING_KIND = 20042;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==", "base64");

function rank(steps) {
  const failed = steps.filter((step) => !step.ok).map((step) => step.name);
  const slow = steps.filter((step) => step.ok && step.ms > (step.budget ?? SLOW_MS)).map((step) => step.name);
  return { failed, slow };
}

function judge(report) {
  assert.ok(report.steps.length >= 18, "the pass did not run every step");
  assert.deepEqual(rank(report.steps).failed, [], "steps failed");
  assert.equal(report.left, 0, "test messages were left behind");
}

if (process.argv.includes("--self-test")) {
  const steps = Array.from({ length: 18 }, (_, index) => ({ name: "s" + index, ok: true, ms: 100 }));
  judge({ steps, left: 0 });
  assert.deepEqual(rank([{ name: "a", ok: true, ms: 9000 }, { name: "b", ok: false, ms: 1 }]), { failed: ["b"], slow: ["a"] });
  for (const bad of [{ steps: steps.slice(1), left: 0 }, { steps: [...steps.slice(1), { name: "x", ok: false, ms: 1 }], left: 0 }, { steps, left: 1 }]) assert.throws(() => judge(bad));
  console.log("DOGFOOD_SELF_TEST_PASS");
  process.exit(0);
}

const { Client, GatewayIntentBits, Events } = await import("discord.js");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot, discordMessageKey } = await import("../dist/live/source.js");
const { zellousVoiceRoomId } = await import("../dist/voice/presence.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { discordRequestWithToken } = await import("../dist/discord-rest.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");
const { TypingRelay } = await import("../dist/live/typing.js");
const { DiscordAdapter } = await import("../dist/adapters/discord.js");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const serverId = resolveServerId(config, ownerHex(config));
const root = channelRoot(serverId, CHANNEL);
const label = "zdbtest-" + randomBytes(4).toString("hex");
const warm = generateSecretKey();
const bare = generateSecretKey();
const pool = new SimplePool();
const startedAt = Math.floor(Date.now() / 1000) - 5;
const steps = [];
const events = [];
const posts = new Map();
const typed = [];
const voiceMoves = [];
const statuses = [];
let lastBotTyping = 0;
const published = [];
const discordIds = new Set();

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.GuildMessageTyping, GatewayIntentBits.GuildVoiceStates] });
client.on(Events.MessageCreate, (message) => { if (message.channelId === CHANNEL) posts.set(message.id, { id: message.id, content: message.content, webhook: Boolean(message.webhookId), author: message.author?.username ?? "", at: Date.now(), reactions: new Set(), deleted: false }); });
client.on(Events.MessageUpdate, (_, message) => { const known = posts.get(message.id); if (known && message.content) { known.content = message.content; known.editedAt = Date.now(); } });
client.on(Events.MessageDelete, (message) => { const known = posts.get(message.id); if (known) known.deleted = true; });
client.on(Events.TypingStart, (typing) => { if (typing.channel?.id === CHANNEL) typed.push({ user: typing.user?.id ?? "", at: Date.now() }); });
client.on(Events.VoiceStateUpdate, (before, after) => { voiceMoves.push({ user: after.id, bot: after.member?.user?.bot ?? false, from: before.channelId, to: after.channelId, at: Date.now() }); });
client.on("raw", (packet) => { if (packet.t === "VOICE_CHANNEL_STATUS_UPDATE") statuses.push({ channel: packet.d.id, status: packet.d.status ?? "", at: Date.now() }); if (packet.t === "MESSAGE_REACTION_ADD" || packet.t === "MESSAGE_REACTION_REMOVE") { const known = posts.get(packet.d.message_id); if (known) { if (packet.t === "MESSAGE_REACTION_ADD") known.reactions.add(packet.d.emoji.name); else known.reactions.delete(packet.d.emoji.name); } } });

async function wait(probe, ms = WAIT_MS) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("nothing happened within " + ms + " ms");
    await sleep(100);
  }
}

async function step(name, action, budget = SLOW_MS) {
  const begun = Date.now();
  try {
    const value = await action(begun);
    const entry = { name, ok: true, ms: Date.now() - begun, budget };
    steps.push(entry);
    console.log("DOGFOOD_STEP " + name + " ok " + entry.ms + "ms" + (entry.ms > budget ? " SLOW" : ""));
    return value;
  } catch (error) {
    steps.push({ name, ok: false, ms: Date.now() - begun, budget });
    console.log("DOGFOOD_STEP " + name + " FAILED " + (error instanceof Error ? error.message : String(error)).slice(0, 200));
    return null;
  }
}

async function typeThroughAdapter() {
  console.log("DOGFOOD_NOTE the only usable bot is the bridge itself, whose typing the bridge skips; feeding this session's real gateway typing event through the adapter code into the live relays");
  let typing = null;
  for (let attempt = 1; attempt <= 3 && !typing; attempt += 1) {
    const heard = new Promise((resolve) => client.once(Events.TypingStart, resolve));
    await rest("POST", "/channels/" + CHANNEL + "/typing");
    lastBotTyping = Date.now();
    typing = await Promise.race([heard, sleep(11000).then(() => null)]);
    if (!typing) console.log("DOGFOOD_NOTE discord sent no typing event for attempt " + attempt);
  }
  assert.ok(typing, "DOGFOOD_FAIL discord sent no typing event in three attempts");
  const relay = new TypingRelay({ rootFor: (channelId) => channelRoot(serverId, channelId), keyFor: (userId) => discordMessageKey(config, userId), publish: (event) => { void Promise.allSettled(pool.publish(config.nostrRelays, event)); }, announce: () => undefined, subscribe: () => undefined, unsubscribe: () => undefined, post: async () => undefined, failed: () => undefined });
  relay.watch([CHANNEL]);
  DiscordAdapter.prototype.typed.call({ config, client: { user: { id: "0" } }, typingListener: (typist) => { relay.fromDiscord(typist); } }, typing);
  const expected = getPublicKey(discordMessageKey(config, client.user.id));
  await wait(seen((event) => event.kind === TYPING_KIND && event.pubkey === expected), 10000);
}

const seen = (match) => () => events.find(match);
const note = (match) => () => [...posts.values()].find(match);
const keep = (event) => { if (verifyEvent(event) && !events.some((known) => known.id === event.id)) events.push({ ...event, at: Date.now() }); };
const follow = (id) => pool.subscribeMany(config.nostrRelays, { kinds: [5, 7], since: startedAt, "#e": [id] }, { onevent: keep });
const refers = (kind, id) => seen((event) => event.kind === kind && event.tags.some((tag) => tag[0] === "e" && tag[1] === id));

async function publish(kind, tags, content, signer = warm, track = true) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, signer);
  await acquireRelayBudget(config, 1);
  const sends = pool.publish(config.nostrRelays, event);
  await Promise.race([Promise.any(sends), sleep(10000).then(() => { throw new Error("no relay accepted a test event"); })]);
  if (track && kind !== 5 && kind !== 0) published.push({ id: event.id, signer });
  return event;
}

async function post(body) {
  const created = await rest("POST", "/channels/" + CHANNEL + "/messages", { allowed_mentions: { parse: [] }, ...body });
  discordIds.add(created.id);
  return created;
}

async function run() {
  await client.login(config.discordToken.reveal());
  await new Promise((resolve) => client.once(Events.ClientReady, resolve));
  const guild = await client.guilds.fetch(config.discordGuildId);
  pool.subscribeMany(config.nostrRelays, { kinds: [42, TYPING_KIND], since: startedAt, "#e": [root] }, { onevent: keep });
  await publish(0, [], JSON.stringify({ name: "dogfood " + label.slice(-4), about: "temporary test identity" }), warm);
  await sleep(3000);

  const first = await step("discord post reaches zellous", async () => { await post({ content: label + " hello" }); return await wait(seen((event) => event.kind === 42 && event.content === label + " hello")); });
  const parent = first ? [...posts.values()].find((item) => item.content === label + " hello") : null;
  if (first) follow(first.id);
  await step("discord reply arrives threaded", async () => { await post({ content: label + " reply", message_reference: { message_id: parent.id } }); const reply = await wait(seen((event) => event.kind === 42 && event.content.endsWith(label + " reply"))); assert.ok(reply.tags.some((tag) => tag[0] === "e" && tag[1] === first.id && tag[3] === "reply")); });
  await step("discord edit arrives", async () => { await rest("PATCH", "/channels/" + CHANNEL + "/messages/" + parent.id, { content: label + " hello edited" }); await wait(seen((event) => event.kind === 42 && event.content.startsWith(label + " hello edited"))); });
  const current = events.filter((event) => event.kind === 42 && event.content.startsWith(label + " hello edited")).at(-1);
  if (current) follow(current.id);
  const emoji = encodeURIComponent("🎉");
  const reaction = await step("discord reaction arrives", async () => { await rest("PUT", "/channels/" + CHANNEL + "/messages/" + parent.id + "/reactions/" + emoji + "/@me"); const found = await wait(seen((event) => event.kind === 7 && event.content === "🎉")); follow(found.id); return found; });
  await step("discord reaction removal arrives", async () => { await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + parent.id + "/reactions/" + emoji + "/@me"); await wait(refers(5, reaction.id)); });
  await step("discord upload arrives", async () => { const form = new FormData(); form.append("payload_json", JSON.stringify({ allowed_mentions: { parse: [] } })); form.append("files[0]", new Blob([PNG], { type: "image/png" }), label + ".png"); const response = await fetch("https://discord.com/api/v10/channels/" + CHANNEL + "/messages", { method: "POST", headers: { Authorization: "Bot " + config.discordToken.reveal() }, body: form, signal: AbortSignal.timeout(15000) }); assert.ok(response.ok, "upload status " + response.status); discordIds.add((await response.json()).id); await wait(seen((event) => event.kind === 42 && event.content.includes(label + ".png"))); });
  await step("discord delete arrives", async () => { await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + parent.id); await wait(refers(5, current.id)); });
  await step("discord typing shows in zellous", async () => { let typist = ""; for (const candidate of config.voiceTokens) { try { typist = (await discordRequestWithToken(candidate.reveal(), "GET", "/users/@me")).id; await discordRequestWithToken(candidate.reveal(), "POST", "/channels/" + CHANNEL + "/typing"); break; } catch { typist = ""; } } if (!typist || typist === client.user.id) { await typeThroughAdapter(); return; } const expected = getPublicKey(discordMessageKey(config, typist)); await wait(seen((event) => event.kind === TYPING_KIND && event.pubkey === expected), 10000); assert.ok(!events.some((event) => event.kind === TYPING_KIND && event.pubkey === ownerHex(config)), "the server owner was shown as typing"); });

  const mine = await step("zellous post reaches discord", async () => { const event = await publish(42, [["e", root, "", "root"]], label + " from zellous"); return { event, post: await wait(note((item) => item.webhook && item.content.includes(label + " from zellous"))) }; });
  await step("zellous reply arrives quoted", async () => { await publish(42, [["e", root, "", "root"], ["e", mine.event.id, "", "reply"]], label + " zellous answer"); const answer = await wait(note((item) => item.content.includes(label + " zellous answer"))); assert.ok(answer.content.includes("replying to")); });
  const edited = await step("zellous edit arrives in place", async () => { const edit = await publish(42, [["e", root, "", "root"], ["edit", mine.event.id, String(mine.event.created_at)]], label + " from zellous changed"); await publish(5, [["e", mine.event.id]], "replaced by an edit"); await wait(() => posts.get(mine.post.id)?.content.includes("from zellous changed")); return edit; });
  const heart = await step("zellous reaction arrives", async () => { const event = await publish(7, [["e", edited.id], ["k", "42"], ["p", getPublicKey(warm)]], "🔥"); await wait(() => posts.get(mine.post.id)?.reactions.has("🔥")); return event; });
  await step("zellous reaction removal arrives", async () => { await publish(5, [["e", heart.id]], "deleted"); await wait(() => !posts.get(mine.post.id)?.reactions.has("🔥")); });
  await step("zellous delete arrives", async () => { await publish(5, [["e", edited.id]], "deleted"); await wait(() => posts.get(mine.post.id)?.deleted); });
  await step("zellous image arrives", async () => { await publish(42, [["e", root, "", "root"], ["imeta", "url https://example.com/" + label + "-z.png", "m image/png"]], ""); await wait(note((item) => item.content.includes(label + "-z.png"))); });
  await sleep(Math.max(0, lastBotTyping + 12000 - Date.now()));
  await step("zellous typing shows in discord", async () => { const before = Date.now(); await publish(TYPING_KIND, [["e", root, "", "root"]], "", warm, false); await wait(() => typed.find((item) => item.user === client.user.id && item.at >= before), 10000); });
  await step("a sender without a profile reaches discord", async () => { await publish(42, [["e", root, "", "root"]], label + " nameless", bare); await wait(note((item) => item.content.includes(label + " nameless"))); }, 15000);
  await step("the next message of a sender without a profile is quick", async () => { await publish(42, [["e", root, "", "root"]], label + " nameless again", bare); await wait(note((item) => item.content.includes(label + " nameless again"))); }, 2500);
  const stranger = generateSecretKey();
  await step("a named sender is not held up by a nameless one", async () => { await publish(42, [["e", root, "", "root"]], label + " stranger first", stranger); await publish(42, [["e", root, "", "root"]], label + " behind it"); await wait(note((item) => item.content.includes(label + " behind it"))); });
  await wait(note((item) => item.content.includes(label + " stranger first"))).catch(() => undefined);

  const channels = await guild.channels.fetch();
  const room = [...channels.values()].find((channel) => channel?.type === 2 && channel.members.size === 0);
  const roomId = room ? zellousVoiceRoomId(serverId, room.name) : "";
  const voiceKey = generateSecretKey();
  const heartbeat = (action) => publish(30078, [["d", "zellous-voice:" + roomId], ["s", serverId]], JSON.stringify({ action, ts: Date.now(), name: "dogfood" }), voiceKey, false);
  let joined = null;
  const beats = [];
  await step("zellous voice join brings a bot into discord voice", async () => { assert.ok(room, "no empty voice channel"); const before = Date.now(); await heartbeat("heartbeat"); beats.push(setInterval(() => { void heartbeat("heartbeat").catch(() => undefined); }, 10000)); joined = await wait(() => voiceMoves.find((move) => move.bot && move.to === room.id && move.at >= before)); }, 8000);
  await step("the voice channel says who is there", async () => { await wait(() => statuses.find((entry) => entry.channel === room?.id && entry.status.length > 0), 20000); }, 3000);
  for (const timer of beats) clearInterval(timer);
  await step("the bridge states its voice limits", async () => { for (let attempt = 0; ; attempt += 1) { const limits = (await (await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health")).json()).limits; if (limits?.zellousRoom?.room && limits.discord.guildMaxBitrateKbps > 0 && limits.discord.video === false && limits.zellousRoom.acceptsFromZellousMaxKbps > 0) { console.log("DOGFOOD_NOTE limits " + JSON.stringify({ room: limits.zellousRoom.room, topology: limits.zellousRoom.topology, accepts: limits.zellousRoom.acceptsFromZellousMaxKbps, discord: limits.discord.guildMaxBitrateKbps })); break; } assert.ok(attempt < 20, "the health report states no voice limits"); await sleep(500); } }, 5000);
  await step("the room is told its voice limits", async () => { for (let attempt = 0; ; attempt += 1) { const event = await pool.get(config.nostrRelays, { kinds: [30078], authors: [ownerHex(config)], "#d": ["zellous-voice-bridge-limits:" + roomId] }, { maxWait: 4000 }); const told = event ? JSON.parse(event.content) : null; if (told?.discord?.guildMaxKbps > 0 && told.discord.camera === false && told.opus?.maxKbps > 0) { console.log("DOGFOOD_NOTE room limits " + event.content); break; } assert.ok(attempt < 10, "the room has no published voice limits"); await sleep(2000); } }, 10000);
  await step("zellous voice leave releases the bot", async () => { assert.ok(joined, "nothing joined"); const before = Date.now(); await heartbeat("leave"); await wait(() => voiceMoves.find((move) => move.user === joined.user && move.to === null && move.at >= before)); }, 8000);
  await step("the voice channel status is cleared", async () => { await wait(() => statuses.filter((entry) => entry.channel === room?.id).at(-1)?.status === "", 20000); }, 8000);
}

async function cleanup() {
  const recent = async () => await rest("GET", "/channels/" + CHANNEL + "/messages?limit=50");
  for (const item of await recent()) if (item.content?.includes(label) || discordIds.has(item.id) || posts.has(item.id) && posts.get(item.id).content.includes(label)) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + item.id).catch(() => undefined);
  for (const item of published) await publish(5, [["e", item.id]], "deleted", item.signer).catch(() => undefined);
  await sleep(8000);
  return (await recent()).filter((item) => item.content?.includes(label)).length;
}

let left = -1;
try { await run(); } catch (error) { console.error("DOGFOOD_ERROR " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { left = await cleanup().catch(() => -1); }
const summary = rank(steps);
console.log("DOGFOOD_SUMMARY " + JSON.stringify({ steps: steps.length, ...summary, left, label }));
await client.destroy();
pool.destroy();
if (!process.exitCode) { try { judge({ steps, left }); console.log("DOGFOOD_PASS label=" + label); } catch (error) { console.error("DOGFOOD_FAIL " + error.message); process.exitCode = 1; } }
process.exit(process.exitCode ?? 0);
