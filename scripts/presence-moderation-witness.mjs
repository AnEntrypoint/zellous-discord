import assert from "node:assert/strict";

function judge(r) {
  assert.ok(r.baseline.joins === 1 && r.baseline.inChannel, "an ordinary person did not bring the bot in");
  assert.ok(r.forged.inChannel && r.forged.leaves === 0, "a ban signed by a stranger or a moderator moved the bot");
  assert.ok(!r.banned.inChannel && r.banned.leftWithinMs < 5000 && r.banned.joinsSince === 0, "a banned person who kept sending presence kept the bot, or brought it back");
  assert.ok(r.unbanned.inChannel, "lifting the ban did not bring the bot back");
  assert.ok(r.arrival.joins === 0 && !r.arrival.inChannel, "a person already banned brought the bot in");
  assert.ok(!r.timedOut.inChannel && r.expired.inChannel, "a timeout did not release the bot, or its end did not bring the bot back");
  assert.ok(!r.disconnected.inChannel && r.rejoined.inChannel, "a disconnected person who stayed kept the bot, or could not come back by joining again");
  assert.ok(r.company.withOther && !r.company.afterOtherLeft, "the bot did not stay for someone allowed, or stayed for the banned one alone");
  assert.ok(r.restart.joins === 0 && !r.restart.inChannel && r.restart.otherBrings, "after a restart a banned person's presence brought the bot in, or nobody could");
}

if (process.argv.includes("--self-test")) {
  const good = { baseline: { joins: 1, inChannel: true }, forged: { inChannel: true, leaves: 0 }, banned: { inChannel: false, leftWithinMs: 900, joinsSince: 0 }, unbanned: { inChannel: true }, arrival: { joins: 0, inChannel: false }, timedOut: { inChannel: false }, expired: { inChannel: true }, disconnected: { inChannel: false }, rejoined: { inChannel: true }, company: { withOther: true, afterOtherLeft: false }, restart: { joins: 0, inChannel: false, otherBrings: true } };
  judge(good);
  const bad = [{ forged: { inChannel: false, leaves: 1 } }, { banned: { inChannel: true, leftWithinMs: 99999, joinsSince: 0 } }, { banned: { inChannel: false, leftWithinMs: 900, joinsSince: 2 } }, { unbanned: { inChannel: false } }, { arrival: { joins: 1, inChannel: true } }, { timedOut: { inChannel: true } }, { disconnected: { inChannel: true } }, { rejoined: { inChannel: false } }, { company: { withOther: true, afterOtherLeft: true } }, { restart: { joins: 1, inChannel: true, otherBrings: true } }];
  for (const item of bad) assert.throws(() => judge({ ...good, ...item }), JSON.stringify(item));
  console.log("PRESENCE_MODERATION_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
  process.exit(0);
}

process.env.ZDBRIDGE_PROBE = "1";
process.env.RELAY_PUBLISH_GATE = "off";
const { mkdtempSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join, resolve } = await import("node:path");
const { SimplePool } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { WebSocketServer, default: WebSocket } = await import("ws");
const { loadConfig } = await import("../dist/config.js");
const { Ledger } = await import("../dist/ledger.js");
const { MappingStore } = await import("../dist/mapping.js");
const { BridgeEchoStore } = await import("../dist/sync/echo.js");
const { NostrAdapter } = await import("../dist/adapters/nostr.js");
const { VoiceReflection } = await import("../dist/voice/reflection.js");
const { zellousVoiceRoomId } = await import("../dist/voice/presence.js");
const { EphemeralRelay } = await import(resolve("node_modules/wireweave/src/ephemeral-relay.js"));
useWebSocketImplementation(WebSocket);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const work = mkdtempSync(join(tmpdir(), "zdb-presmod-"));
const relay = new EphemeralRelay({ WebSocketServer });
await sleep(300);
const url = relay.url ?? "ws://127.0.0.1:" + String(relay.port ?? relay.wss?.address().port);
const pool = new SimplePool();
const closers = [];
const beats = new Map();
const result = {};
const note = (name, value) => { result[name] = value; console.log("PRESMOD_STEP " + name + " " + JSON.stringify(value)); };
try {
  const keys = { owner: generateSecretKey(), admin: generateSecretKey(), moderator: generateSecretKey(), stranger: generateSecretKey(), target: generateSecretKey(), other: generateSecretKey() };
  const pub = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, getPublicKey(key)]));
  const serverId = pub.owner + ":presmod";
  const voiceId = "555555555555555555";
  const roomName = "lounge";
  const roomId = zellousVoiceRoomId(serverId, roomName);
  let clock = Math.floor(Date.now() / 1000);
  const send = async (key, tags, content, createdAt) => { const event = finalizeEvent({ kind: 30078, created_at: createdAt, tags, content: JSON.stringify(content) }, key); await Promise.any(pool.publish([url], event)); return event; };
  const control = (key, tags, content) => { clock = Math.max(Math.floor(Date.now() / 1000), clock + 1); return send(key, tags, content, clock); };
  const moderate = (key, ns, content = {}) => control(key, [["d", "zellous-" + ns + ":" + serverId + ":" + pub.target], ["s", serverId]], { action: ns, pubkey: pub.target, ...content });
  const kick = (key) => control(key, [["d", "zellous-kick:" + pub.target], ["s", serverId]], {});
  const presence = (name, action) => send(keys[name], [["d", "zellous-voice:" + roomId], ["s", serverId]], { action, ts: Date.now() }, Math.floor(Date.now() / 1000));
  const arrive = async (name) => { clearInterval(beats.get(name)); await presence(name, "join"); beats.set(name, setInterval(() => { void presence(name, "heartbeat"); }, 4000)); };
  const depart = async (name) => { clearInterval(beats.get(name)); beats.delete(name); await presence(name, "leave"); };
  await control(keys.owner, [["d", "zellous-roles:" + serverId]], { admins: [pub.admin], mods: [pub.moderator], editors: [] });
  const quiet = { info: () => undefined, warn: () => undefined, error: (message) => console.log("PRESMOD_BRIDGE_ERROR " + message), child: () => quiet };
  const start = async (label) => {
    const dir = mkdtempSync(join(work, label + "-"));
    const config = loadConfig({ DISCORD_TOKEN: "witness-token-never-used", DISCORD_GUILD_ID: "333333333333333333", DISCORD_VOICE_TOKENS: "", BRIDGE_STATE_DIR: dir, ZELLOUS_RELAYS: url, BRIDGE_PRIVATE_KEY_HEX: Buffer.from(generateSecretKey()).toString("hex") });
    const mapping = new MappingStore(new Ledger(join(dir, "ledger.jsonl")));
    mapping.upsertRoom({ roomId: "room-" + voiceId, discordId: voiceId, zellousId: "room-" + voiceId, serverId, guildId: config.discordGuildId, type: "voice", parentId: null, position: 0, name: roomName, topic: null }, "discord");
    const adapter = new NostrAdapter(config, serverId, quiet, mapping, new BridgeEchoStore(dir));
    const reflection = new VoiceReflection(config, serverId, quiet, (id) => (id === voiceId ? roomName : null));
    const bot = { humans: new Set(), joins: 0, leaves: 0 };
    reflection.discordPool.join = async (_guild, channelId, userId) => { if (bot.humans.size === 0) bot.joins += 1; bot.humans.add(userId); return { identity: "bot", botUserId: "1", channelId, moved: false, shared: bot.humans.size > 1 }; };
    reflection.discordPool.leave = (userId) => { if (!bot.humans.delete(userId)) return null; if (bot.humans.size === 0) bot.leaves += 1; return "bot"; };
    reflection.discordPool.identityIn = () => (bot.humans.size > 0 ? "bot" : null);
    reflection.zellousBridge.join = async () => undefined;
    reflection.zellousBridge.leave = async () => undefined;
    reflection.started = true;
    const stop = await adapter.subscribe(async (event) => { if (event.operation.startsWith("voice.")) await reflection.ingest(event); });
    const close = async () => { await stop(); await adapter.close(); await reflection.stop?.(); };
    closers.push(close);
    return { adapter, bot, close, inChannel: () => bot.humans.size > 0 };
  };
  const until = async (check, ms) => { const from = Date.now(); while (!check() && Date.now() - from < ms) await sleep(100); return Date.now() - from; };
  const live = await start("first");
  await sleep(9000);

  await arrive("target");
  await until(() => live.inChannel(), 15000);
  note("baseline", { joins: live.bot.joins, inChannel: live.inChannel() });
  await moderate(keys.stranger, "ban");
  await moderate(keys.moderator, "ban");
  await sleep(5000);
  note("forged", { inChannel: live.inChannel(), leaves: live.bot.leaves });
  await moderate(keys.admin, "ban");
  const leftWithinMs = await until(() => !live.inChannel(), 15000);
  const joins = live.bot.joins;
  await sleep(6000);
  await arrive("target");
  await sleep(6000);
  note("banned", { inChannel: live.inChannel(), leftWithinMs, joinsSince: live.bot.joins - joins });
  await moderate(keys.admin, "unban");
  await until(() => live.inChannel(), 10000);
  note("unbanned", { inChannel: live.inChannel() });

  await depart("target");
  await until(() => !live.inChannel(), 10000);
  await moderate(keys.admin, "ban");
  await sleep(2000);
  const before = live.bot.joins;
  await arrive("target");
  await sleep(12000);
  note("arrival", { joins: live.bot.joins - before, inChannel: live.inChannel() });
  await moderate(keys.admin, "unban");
  await until(() => live.inChannel(), 10000);

  const expiry = Math.floor(Date.now() / 1000) + 15;
  await moderate(keys.moderator, "timeout", { expiry });
  await until(() => !live.inChannel(), 8000);
  note("timedOut", { inChannel: live.inChannel() });
  await sleep(Math.max(0, expiry * 1000 - Date.now()));
  await until(() => live.inChannel(), 8000);
  note("expired", { inChannel: live.inChannel() });

  await sleep(1500);
  await kick(keys.admin);
  await until(() => !live.inChannel(), 8000);
  await sleep(5000);
  note("disconnected", { inChannel: live.inChannel() });
  await sleep(1500);
  await arrive("target");
  await until(() => live.inChannel(), 10000);
  note("rejoined", { inChannel: live.inChannel() });

  await arrive("other");
  await sleep(3000);
  await moderate(keys.admin, "ban");
  await sleep(4000);
  const withOther = live.inChannel() && !live.bot.humans.has("zellous:" + pub.target);
  await depart("other");
  await until(() => !live.inChannel(), 10000);
  await sleep(3000);
  note("company", { withOther, afterOtherLeft: live.inChannel() });

  await live.close();
  closers.length = 0;
  const again = await start("second");
  await sleep(20000);
  const restartJoins = again.bot.joins;
  const restartIn = again.inChannel();
  await arrive("other");
  await until(() => again.inChannel(), 15000);
  note("restart", { joins: restartJoins, inChannel: restartIn, otherBrings: again.inChannel() });
  judge(result);
  console.log("PRESENCE_MODERATION_WITNESS_PASS refused=" + String(again.adapter.voiceAdmission().refused));
} finally {
  for (const timer of beats.values()) clearInterval(timer);
  for (const close of closers) await close().catch(() => undefined);
  pool.destroy();
  await relay.close?.();
  rmSync(work, { recursive: true, force: true });
}
process.exit(0);
