import assert from "node:assert/strict";

const ROUTES = ["chat", "edit", "reaction", "forumPost", "forumReply", "typing"];

function judge(r) {
  for (const name of ["baseline", "forged", "unbanned", "expired"]) for (const route of ROUTES) assert.equal(r[name][route], true, name + ": " + route + " from an allowed person did not reach Discord");
  for (const name of ["banned", "timedOut"]) {
    for (const route of ROUTES) assert.equal(r[name][route], false, name + ": " + route + " from a " + name + " person reached Discord");
    assert.equal(r[name].other, true, name + ": someone else was silenced too");
  }
  assert.ok(r.restart.fromBanned === 0 && r.restart.fromOther > 0, "after a restart a banned person's messages were replayed to Discord, or nothing was replayed at all");
}

if (process.argv.includes("--self-test")) {
  const all = (value, other = true) => ({ chat: value, edit: value, reaction: value, forumPost: value, forumReply: value, typing: value, other });
  const good = { baseline: all(true), forged: all(true), banned: all(false), unbanned: all(true), timedOut: all(false), expired: all(true), restart: { fromBanned: 0, fromOther: 3 } };
  judge(good);
  const bad = [{ forged: all(false) }, { banned: all(true) }, { banned: { ...all(false), typing: true } }, { banned: { ...all(false), forumReply: true } }, { banned: all(false, false) }, { unbanned: all(false) }, { timedOut: { ...all(false), reaction: true } }, { expired: all(false) }, { restart: { fromBanned: 1, fromOther: 3 } }, { restart: { fromBanned: 0, fromOther: 0 } }];
  for (const item of bad) assert.throws(() => judge({ ...good, ...item }), JSON.stringify(item));
  console.log("TEXT_MODERATION_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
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
const { MessageLinks } = await import("../dist/live/links.js");
const { NostrAdapter } = await import("../dist/adapters/nostr.js");
const { ForumBridge } = await import("../dist/forum/bridge.js");
const { ForumStore } = await import("../dist/forum/store.js");
const { TypingRelay } = await import("../dist/live/typing.js");
const { channelRoot } = await import("../dist/live/source.js");
const { EphemeralRelay } = await import(resolve("node_modules/wireweave/src/ephemeral-relay.js"));
useWebSocketImplementation(WebSocket);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const work = mkdtempSync(join(tmpdir(), "zdb-textmod-"));
const relay = new EphemeralRelay({ WebSocketServer });
await sleep(300);
const url = relay.url ?? "ws://127.0.0.1:" + String(relay.port ?? relay.wss?.address().port);
const pool = new SimplePool();
const closers = [];
const result = {};
const note = (name, value) => { result[name] = value; console.log("TEXTMOD_STEP " + name + " " + JSON.stringify(value)); };
try {
  const keys = { owner: generateSecretKey(), admin: generateSecretKey(), moderator: generateSecretKey(), stranger: generateSecretKey(), target: generateSecretKey(), other: generateSecretKey() };
  const pub = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, getPublicKey(key)]));
  const serverId = pub.owner + ":textmod";
  const textId = "111111111111111111";
  const forumId = "222222222222222222";
  let clock = Math.floor(Date.now() / 1000);
  const send = async (key, kind, tags, content, createdAt = Math.floor(Date.now() / 1000)) => { const event = finalizeEvent({ kind, created_at: createdAt, tags, content }, key); await Promise.any(pool.publish([url], event)); return event; };
  const control = (key, tags, content) => { clock = Math.max(Math.floor(Date.now() / 1000), clock + 1); return send(key, 30078, tags, JSON.stringify(content), clock); };
  const moderate = (key, ns, content = {}) => control(key, [["d", "zellous-" + ns + ":" + serverId + ":" + pub.target], ["s", serverId]], { action: ns, pubkey: pub.target, ...content });
  await control(keys.owner, [["d", "zellous-roles:" + serverId]], { admins: [pub.admin], mods: [pub.moderator], editors: [] });
  const root = channelRoot(serverId, textId);
  const forumRoot = channelRoot(serverId, forumId);
  const quiet = { info: () => undefined, warn: () => undefined, error: (message) => console.log("TEXTMOD_BRIDGE_ERROR " + message), child: () => quiet };
  const start = async (label) => {
    const dir = mkdtempSync(join(work, label + "-"));
    const config = loadConfig({ DISCORD_TOKEN: "witness-token-never-used", DISCORD_GUILD_ID: "333333333333333333", DISCORD_VOICE_TOKENS: "", BRIDGE_STATE_DIR: dir, ZELLOUS_RELAYS: url, BRIDGE_PRIVATE_KEY_HEX: Buffer.from(generateSecretKey()).toString("hex") });
    const mapping = new MappingStore(new Ledger(join(dir, "ledger.jsonl")));
    mapping.upsertRoom({ roomId: "room-" + textId, discordId: textId, zellousId: "room-" + textId, serverId, guildId: config.discordGuildId, type: "text", parentId: null, position: 0, name: "general", topic: null }, "discord");
    const links = new MessageLinks(null);
    const adapter = new NostrAdapter(config, serverId, quiet, mapping, new BridgeEchoStore(dir), links);
    const forwarded = [];
    const stop = await adapter.subscribe(async (event) => { if (!event.payload.suppressed && event.operation.startsWith("message.")) forwarded.push(event); });
    const side = { publish: (event) => adapter.pool.publish(event), subscribe: (id, filters, onEvent, onEose) => adapter.sidePool.subscribe(id, filters, onEvent, onEose), unsubscribe: (id) => adapter.sidePool.unsubscribe?.(id) };
    const calls = [];
    let next = 900000000000000000n;
    const call = async (_config, method, path, body) => { if (method === "POST") { calls.push({ path, text: String(body?.content ?? body?.message?.content ?? "") }); next += 1n; return { id: String(next) }; } return path.includes("/threads") ? { threads: [] } : []; };
    const forum = new ForumBridge(config, serverId, quiet, side, () => [forumId], new ForumStore(dir), call, async () => undefined, adapter.names, adapter.textModeration);
    forum.start();
    const typed = [];
    const typing = new TypingRelay({ rootFor: (id) => channelRoot(serverId, id), keyFor: () => generateSecretKey(), publish: () => undefined, announce: () => undefined, subscribe: side.subscribe, unsubscribe: side.unsubscribe, post: async (id) => { typed.push(id); }, failed: () => undefined, allowed: (pubkey) => adapter.textModeration.clear(pubkey) });
    typing.watch([textId]);
    const close = async () => { typing.stop(); forum.stop(); await stop(); await adapter.close(); };
    closers.push(close);
    return { adapter, links, forwarded, calls, typed, close };
  };
  const live = await start("first");
  await sleep(10000);
  const anchor = await send(keys.other, 42, [["e", root, "", "root"]], "anchor " + Date.now());
  const base = await send(keys.other, 11, [["e", forumRoot, "", "root"], ["title", "base post"]], "base post body");
  live.links.add({ zellousId: anchor.id, discordIds: ["444444444444444444"], channelId: textId, origin: "zellous", authorPubkey: pub.other, name: "other", text: "anchor", createdAt: anchor.created_at });
  await sleep(6000);
  const original = await send(keys.target, 42, [["e", root, "", "root"]], "original " + Date.now());
  await sleep(3000);
  const arrived = async (done, most = 90000) => { const deadline = Date.now() + most; while (!done() && Date.now() < deadline) await sleep(1000); };
  const round = async (name, allowed = true) => {
    const mark = name + "-" + String(Date.now());
    const before = live.typed.length;
    const chat = await send(keys.target, 42, [["e", root, "", "root"]], "chat " + mark);
    const edit = await send(keys.target, 42, [["e", root, "", "root"], ["edit", original.id, String(original.created_at)]], "edit " + mark);
    const reaction = await send(keys.target, 7, [["e", anchor.id], ["k", "42"]], "+");
    await send(keys.target, 11, [["e", forumRoot, "", "root"], ["title", "post " + mark]], "post " + mark);
    await send(keys.target, 1111, [["E", base.id], ["K", "11"], ["e", base.id], ["k", "11"]], "reply " + mark);
    await send(keys.target, 20042, [["e", root, "", "root"]], "");
    const other = await send(keys.other, 42, [["e", root, "", "root"]], "other " + mark);
    const got = (event) => live.forwarded.some((item) => item.sourceId === event.id);
    const posted = (text) => live.calls.some((item) => item.text.includes(text));
    await sleep(10000);
    await arrived(() => got(other) && (!allowed || (got(chat) && got(edit) && got(reaction) && posted("post " + mark) && posted("reply " + mark) && live.typed.length > before)));
    note(name, { chat: got(chat), edit: got(edit), reaction: got(reaction), forumPost: posted("post " + mark), forumReply: posted("reply " + mark), typing: live.typed.length > before, other: got(other) });
    live.links.removeReaction?.(reaction.id);
  };
  const settle = () => sleep(3000);
  await round("baseline");
  await moderate(keys.stranger, "ban");
  await moderate(keys.stranger, "timeout", { expiry: Math.floor(Date.now() / 1000) + 3600 });
  await moderate(keys.moderator, "ban");
  await settle();
  await round("forged");
  await moderate(keys.admin, "ban");
  await settle();
  await round("banned", false);
  await moderate(keys.admin, "unban");
  await settle();
  await round("unbanned");
  const expiry = Math.floor(Date.now() / 1000) + 25;
  await moderate(keys.moderator, "timeout", { expiry });
  await settle();
  await round("timedOut", false);
  await sleep(Math.max(0, expiry * 1000 - Date.now()) + 2000);
  await round("expired");
  await moderate(keys.admin, "ban");
  await settle();
  await send(keys.target, 42, [["e", root, "", "root"]], "sent while away " + Date.now());
  await live.close();
  closers.length = 0;
  const again = await start("second");
  await sleep(10000);
  await arrived(() => again.forwarded.some((item) => item.actor.sourceUserId === pub.other));
  await sleep(10000);
  const authors = again.forwarded.map((item) => item.actor.sourceUserId);
  note("restart", { fromBanned: authors.filter((author) => author === pub.target).length, fromOther: authors.filter((author) => author === pub.other).length });
  judge(result);
  console.log("TEXT_MODERATION_WITNESS_PASS withheld=" + String(again.adapter.textModeration.withheld));
} finally {
  for (const close of closers) await close().catch(() => undefined);
  pool.destroy();
  await relay.close?.();
  rmSync(work, { recursive: true, force: true });
}
process.exit(0);
