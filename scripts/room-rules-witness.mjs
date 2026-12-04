import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const PHASES = ["baseline", "screening", "verification", "slowmode", "restarted", "automod", "cleared"];
const WANTED = {
  baseline: { zellous: ["allowed"], discord: ["allowed"] },
  screening: { zellous: ["not-admitted", "allowed"], discord: ["allowed", "not-admitted"] },
  verification: { zellous: ["proof-of-work", "allowed"], discord: ["allowed"] },
  slowmode: { zellous: ["allowed", "slowmode"], discord: ["allowed", "slowmode"] },
  restarted: { zellous: ["slowmode"], discord: ["slowmode"] },
  automod: { zellous: ["automod-word", "allowed"], discord: ["automod-word", "allowed"] },
  cleared: { zellous: ["allowed"], discord: ["allowed"] }
};

function judge(result) {
  for (const phase of PHASES) for (const side of ["zellous", "discord"]) assert.deepEqual(result.phases[phase]?.[side], WANTED[phase][side], phase + ": the " + side + " side was not judged as the room rules ask");
  assert.ok(result.admission.byBridgeRole && result.admission.independentReader, "the Discord author was not admitted by the Bridge role as another reader sees it");
  assert.ok(!result.admission.refusedReadmitted, "a Discord author staff refused was admitted again");
  assert.ok(result.work.bits > 0 && result.work.met, "the Discord message did not carry the work the level asks");
  assert.deepEqual(result.voiceKey, ["off", "voice-key-not-admitted", "admitted"], "the voice key screening line did not follow the server");
}

if (process.argv.includes("--self-test")) {
  const good = { phases: structuredClone(WANTED), admission: { byBridgeRole: true, independentReader: true, refusedReadmitted: false }, work: { bits: 10, met: true }, voiceKey: ["off", "voice-key-not-admitted", "admitted"] };
  judge(good);
  const bad = [{ admission: { ...good.admission, byBridgeRole: false } }, { admission: { ...good.admission, refusedReadmitted: true } }, { work: { bits: 10, met: false } }, { voiceKey: ["off", "off", "off"] }];
  for (const phase of PHASES) bad.push({ phases: { ...good.phases, [phase]: { zellous: ["allowed", "allowed", "allowed"], discord: WANTED[phase].discord } } });
  for (const change of bad) assert.throws(() => judge({ ...good, ...change }));
  console.log("ROOM_RULES_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
  process.exit(0);
}

process.env.ZDBRIDGE_PROBE = "1";
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { SimplePool, verifyEvent } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { policy } = await import("wireweave");
const { default: WebSocket } = await import("ws");
const { loadConfigFromEnvFile, SecretString } = await import("../dist/config.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { bridgeStateKey, publicKeyHex } = await import("../dist/identity.js");
const { Ledger } = await import("../dist/ledger.js");
const { MappingStore } = await import("../dist/mapping.js");
const { BridgeEchoStore } = await import("../dist/sync/echo.js");
const { MessageLinks } = await import("../dist/live/links.js");
const { NostrAdapter } = await import("../dist/adapters/nostr.js");
const { withWork } = await import("../dist/live/work.js");
const { channelRoot } = await import("../dist/live/source.js");
const { voiceBridgePubkey } = await import("../dist/voice/zellous.js");

useWebSocketImplementation(WebSocket);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const base = loadConfigFromEnvFile();
const relays = base.nostrRelays;
const label = "zdbrules-" + randomBytes(4).toString("hex");
const owner = generateSecretKey();
const ownerPub = getPublicKey(owner);
const serverId = ownerPub + ":" + label;
const textId = "777777777777777701";
const room = "room-" + textId;
const root = channelRoot(serverId, textId);
const work = mkdtempSync(join(tmpdir(), "zdb-rules-"));
const stateDir = join(work, "state");
const pool = new SimplePool();
const mine = [];
const keys = new Map([[ownerPub, owner]]);
const withheld = [];
const forwarded = [];
let bridge = null;
let clock = 0;

const note = (name, value) => console.log("ROOM_RULES_STEP " + name + " " + JSON.stringify(value));

async function query(filter) {
  const events = await Promise.race([pool.querySync(relays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])]);
  return events.filter((event) => verifyEvent(event));
}

async function until(name, probe, ms = 90000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for " + name);
    await sleep(500);
  }
}

async function send(key, kind, tags, content) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key);
  await deliver(event);
  return event;
}

async function deliver(event) {
  await acquireRelayBudget(base, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(relays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.filter((entry) => entry.status === "fulfilled").length >= 3, "fewer than three relays accepted a witness event of kind " + String(event.kind));
  if (event.kind !== 5) mine.push(event);
}

const record = (d, content) => send(owner, 30078, [["d", d], ["s", serverId]], JSON.stringify(content));
const state = () => bridge.adapter.zellousRules.ports.state();

async function rules(name, body, seen) {
  await sleep(Math.max(0, clock + 2000 - Date.now()));
  await record("zellous-rules:" + serverId, body);
  clock = Date.now();
  await until("the bridge reading the " + name + " rules", () => seen(state().rules));
  await sleep(1500);
}

function newcomer() {
  const key = generateSecretKey();
  keys.set(getPublicKey(key), key);
  return key;
}

async function zellousSays(key, content, mined = 0) {
  let event = finalizeEvent({ kind: 42, created_at: Math.floor(Date.now() / 1000), tags: [["e", root, "", "root"]], content }, key);
  if (mined) event = await withWork(event, key, mined);
  const pubkey = getPublicKey(key);
  const before = withheld.filter((item) => item.author === pubkey.slice(0, 8)).length;
  await deliver(event);
  return await until("a verdict on the Zellous message " + content, () => {
    if (forwarded.includes(content)) return "allowed";
    const refusals = withheld.filter((item) => item.author === pubkey.slice(0, 8));
    return refusals.length > before ? refusals.at(-1).reason : null;
  });
}

let discordSerial = 0;
function discordPubkey(userId) {
  const key = bridge.adapter.writer.keyFor(userId);
  keys.set(publicKeyHex(key), key);
  return publicKeyHex(key);
}

async function discordSays(userId, content) {
  const pubkey = discordPubkey(userId);
  discordSerial += 1;
  const id = String(900000000000000000n + BigInt(discordSerial));
  const before = withheld.filter((item) => item.author === pubkey.slice(0, 8)).length;
  await acquireRelayBudget(base, 3);
  await bridge.adapter.writer.message({ messageId: "message-" + id, discordId: id, zellousEventId: null, roomId: room, author: { source: "discord", sourceUserId: userId, bridgePubkey: null, displayName: label + "-" + userId.slice(-2), avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 }, false);
  const refusals = withheld.filter((item) => item.author === pubkey.slice(0, 8));
  if (refusals.length > before) {
    await sleep(4000);
    assert.ok(!(await query({ kinds: [42], authors: [pubkey], limit: 50 })).some((event) => event.content === content), "a refused Discord message is on the relays");
    return refusals.at(-1).reason;
  }
  await until("the Discord message " + content + " on the relays", async () => (await query({ kinds: [42], authors: [pubkey], limit: 50 })).find((event) => event.content === content));
  return "allowed";
}

async function start(run) {
  const config = { ...base, discordToken: new SecretString("witness-token-never-used"), nostrRelays: relays, bridgeStateDir: stateDir, zellousServerOwnerHex: ownerPub, zellousServerId: serverId, bridgePrivateKeyHex: null };
  const log = (message, meta) => { if (message.endsWith("content withheld from discord") || message.endsWith("content withheld from zellous")) withheld.push({ author: meta.author, reason: meta.reason }); };
  const logger = { info: log, warn: () => undefined, error: (message) => console.log("ROOM_RULES_BRIDGE_ERROR " + message), child: () => logger };
  const mapping = new MappingStore(new Ledger(join(work, "ledger-" + run + ".jsonl")));
  mapping.upsertRoom({ roomId: room, discordId: textId, zellousId: room, serverId, guildId: base.discordGuildId, type: "text", parentId: null, position: 0, name: "general", topic: null }, "discord");
  const adapter = new NostrAdapter(config, serverId, logger, mapping, new BridgeEchoStore(stateDir), new MessageLinks(join(work, "links.json")));
  const role = adapter.bridgeRole({ stateKey: bridgeStateKey(config), ownerKey: null, voicePubkey: voiceBridgePubkey(config), voiceRooms: () => [], log: () => undefined });
  const stop = await adapter.subscribe(async (event) => { if (!event.payload.suppressed && event.operation === "message.create") forwarded.push(event.payload.message.content); });
  role.start();
  keys.set(publicKeyHex(bridgeStateKey(config)), bridgeStateKey(config));
  keys.set(voiceBridgePubkey(config), null);
  bridge = { adapter, role, stateKey: bridgeStateKey(config), voice: voiceBridgePubkey(config), close: async () => { role.close(); await stop(); await adapter.close(); } };
  await until("the first policy read", () => adapter.policyReads().health === "full");
  return bridge;
}

const result = { phases: {}, admission: {}, work: {}, voiceKey: [] };
const phase = (name, zellous, discord) => { result.phases[name] = { zellous, discord }; note(name, result.phases[name]); };
const say = (text) => label + " " + text;

try {
  await start("first");
  const statePub = publicKeyHex(bridge.stateKey);
  await record("zellous-member:" + serverId + ":" + statePub, { roles: ["bridge"] });
  await until("the Bridge role", () => bridge.role.signingWith() === "role");
  await sleep(3000);
  const regular = newcomer();
  const author = "400000000000000011";

  phase("baseline", [await zellousSays(regular, say("before any rule"))], [await discordSays(author, say("discord before any rule"))]);
  result.voiceKey.push(bridge.role.report().voice.screening);

  await rules("screening", { screening: { since: Math.floor(Date.now() / 1000) - 1 } }, (set) => set.screening);
  result.voiceKey.push(bridge.role.report().voice.screening);
  const stranger = newcomer();
  const screenedZellous = [await zellousSays(stranger, say("let me in"))];
  await record("zellous-admit:" + serverId + ":" + getPublicKey(stranger), { admitted: true });
  await until("the admission of the Zellous person", () => state().admitted.has(getPublicKey(stranger)));
  screenedZellous.push(await zellousSays(stranger, say("now admitted")));
  const joiner = "400000000000000012";
  const barredUser = "400000000000000013";
  await record("zellous-admit:" + serverId + ":" + discordPubkey(barredUser), { admitted: false });
  await sleep(4000);
  phase("screening", screenedZellous, [await discordSays(joiner, say("discord joiner")), await discordSays(barredUser, say("discord refused by staff"))]);
  const joinerPub = discordPubkey(joiner);
  const admissions = await until("the bridge admission on the relays", async () => { const found = await query({ kinds: [30078], "#d": ["zellous-admit:" + serverId + ":" + joinerPub] }); return found.length ? found : null; });
  result.admission.byBridgeRole = admissions.some((event) => event.pubkey === statePub);
  const everything = await query({ kinds: [30078], "#s": [serverId], limit: 500 });
  const seen = policy.resolve({ events: everything, server: serverId, verify: () => true });
  result.admission.independentReader = seen.admitted.has(joinerPub) && !seen.admitted.has(discordPubkey(barredUser));
  result.admission.refusedReadmitted = everything.some((event) => event.pubkey === statePub && event.tags.some((tag) => tag[0] === "d" && tag[1].endsWith(discordPubkey(barredUser))));
  note("admission", result.admission);
  await record("zellous-admit:" + serverId + ":" + bridge.voice, { admitted: true });
  await until("the voice key admission", () => bridge.role.report().voice.screening === "admitted");
  result.voiceKey.push(bridge.role.report().voice.screening);
  note("voiceKey", result.voiceKey);

  await rules("verification", { verification: 1 }, (set) => set.verification === 1 && !set.screening);
  const worker = newcomer();
  const bits = policy.LEVEL_BITS[1];
  const verified = "400000000000000014";
  phase("verification", [await zellousSays(worker, say("no work")), await zellousSays(worker, say("with work"), bits)], [await discordSays(verified, say("discord with work"))]);
  const carried = (await query({ kinds: [42], authors: [discordPubkey(verified)] })).find((event) => event.content === say("discord with work"));
  result.work = { bits, met: Boolean(carried) && policy.workDone(carried.id, bits) };
  note("work", result.work);

  const slow = { slowmode: { [room]: 900 }, slowmodeSince: { [room]: Math.floor(Date.now() / 1000) } };
  await rules("slowmode", slow, (set) => set.slowmode?.has(room) && !set.verification);
  const hasty = newcomer();
  const chatty = "400000000000000015";
  const slowZellous = [await zellousSays(hasty, say("slow one")), await zellousSays(hasty, say("slow two"))];
  const slowDiscord = [await discordSays(chatty, say("discord slow one")), await discordSays(chatty, say("discord slow two"))];
  phase("slowmode", slowZellous, slowDiscord);
  await bridge.close();
  await sleep(2000);
  await start("second");
  await until("the slowmode after the restart", () => state().rules.slowmode?.has(room) && bridge.role.signingWith() === "role");
  await sleep(3000);
  phase("restarted", [await zellousSays(hasty, say("slow after restart"))], [await discordSays(chatty, say("discord slow after restart"))]);

  await rules("automod", { automod: { words: ["zdbforbidden"], action: "delete", since: Math.floor(Date.now() / 1000) - 1 } }, (set) => set.automod?.action === "delete" && !set.slowmode?.size);
  const rude = newcomer();
  const loud = "400000000000000016";
  phase("automod", [await zellousSays(rude, say("a zdbforbidden word")), await zellousSays(rude, say("a polite word"))], [await discordSays(loud, say("discord zdbforbidden word")), await discordSays(loud, say("discord polite word"))]);

  await rules("cleared", {}, (set) => !set.automod && !set.slowmode?.size && !set.screening);
  phase("cleared", [await zellousSays(rude, say("zdbforbidden is fine now"))], [await discordSays(loud, say("discord zdbforbidden is fine now"))]);

  judge(result);
  console.log("ROOM_RULES_WITNESS_PASS server=throwaway relays=" + String(relays.length) + " discord=stand-in");
} catch (error) {
  console.log("ROOM_RULES_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  if (bridge) await bridge.close().catch(() => undefined);
  const authors = [...keys.keys()];
  const published = await query({ authors, kinds: [0, 42, 30078, 20042], limit: 500 });
  const targets = new Map(published.concat(mine).map((event) => [event.id, event]));
  let removed = 0;
  let kept = 0;
  for (const [pubkey, key] of keys) {
    const own = [...targets.values()].filter((event) => event.pubkey === pubkey && !(event.kind >= 20000 && event.kind < 30000));
    if (!own.length) continue;
    if (!key) { kept += own.length; continue; }
    const tags = own.flatMap((event) => event.kind === 30078 ? [["e", event.id], ["a", "30078:" + pubkey + ":" + (event.tags.find((tag) => tag[0] === "d")?.[1] ?? "")]] : [["e", event.id]]);
    try { await send(key, 5, tags, "witness cleanup"); removed += own.length; } catch (error) { kept += own.length; console.log("ROOM_RULES_CLEANUP_ERROR " + error.message); }
  }
  await sleep(4000);
  const residue = [];
  for (const url of relays) {
    const left = await Promise.race([pool.querySync([url], { authors, kinds: [42], limit: 500 }, { maxWait: 6000 }), sleep(9000).then(() => null)]);
    residue.push(new URL(url).host + "=" + (left ? String(left.length) : "no-answer"));
  }
  console.log("ROOM_RULES_CLEANUP server=" + label + " requested=" + String(removed) + " unsigned=" + String(kept) + " chatStillServed " + residue.join(" "));
  pool.destroy();
  rmSync(work, { recursive: true, force: true });
}
setTimeout(() => process.exit(process.exitCode ?? 0), 500);
