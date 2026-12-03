import assert from "node:assert/strict";

function judge(r) {
  assert.ok(r.plain.chat.startsWith("Zellous guest ") && r.plain.forum === r.plain.chat, "a person with no profile and no nickname did not show as a guest");
  for (const where of ["chat", "forum"]) {
    assert.equal(r.byModerator[where], "Quiet Corner", where + ": a moderator's nickname did not show");
    assert.equal(r.byAdmin[where], "Front Desk", where + ": an admin's later nickname did not show");
    assert.equal(r.forged[where], "Front Desk", where + ": a stranger's nickname was accepted");
    assert.equal(r.own[where], "My Own Name", where + ": the person's own later server nickname did not win");
    assert.equal(r.cleared[where], r.plain.chat, where + ": clearing the nickname did not fall back");
    assert.equal(r.restart[where], "After Restart", where + ": the nickname was lost across a restart");
  }
  assert.ok(r.admin.chat.startsWith("Zellous guest "), "a moderator renamed an admin");
}

if (process.argv.includes("--self-test")) {
  const both = (value) => ({ chat: value, forum: value });
  const good = { plain: both("Zellous guest ab12"), byModerator: both("Quiet Corner"), byAdmin: both("Front Desk"), forged: both("Front Desk"), own: both("My Own Name"), cleared: both("Zellous guest ab12"), admin: both("Zellous guest cd34"), restart: both("After Restart") };
  judge(good);
  const bad = [{ byModerator: both("Zellous guest ab12") }, { byAdmin: { chat: "Front Desk", forum: "Quiet Corner" } }, { forged: both("no") }, { own: both("Front Desk") }, { cleared: both("My Own Name") }, { admin: both("no") }, { restart: both("Zellous guest ab12") }];
  for (const item of bad) assert.throws(() => judge({ ...good, ...item }), JSON.stringify(item));
  console.log("MODERATOR_NICK_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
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
const { ForumBridge } = await import("../dist/forum/bridge.js");
const { ForumStore } = await import("../dist/forum/store.js");
const { channelRoot } = await import("../dist/live/source.js");
const { EphemeralRelay } = await import(resolve("node_modules/wireweave/src/ephemeral-relay.js"));
useWebSocketImplementation(WebSocket);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const work = mkdtempSync(join(tmpdir(), "zdb-nicks-"));
const relay = new EphemeralRelay({ WebSocketServer });
await sleep(300);
const url = relay.url ?? "ws://127.0.0.1:" + String(relay.port ?? relay.wss?.address().port);
const pool = new SimplePool();
const closers = [];
const result = {};
const note = (name, value) => { result[name] = value; console.log("NICK_STEP " + name + " " + JSON.stringify(value)); };
try {
  const keys = { owner: generateSecretKey(), admin: generateSecretKey(), moderator: generateSecretKey(), stranger: generateSecretKey(), target: generateSecretKey() };
  const pub = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, getPublicKey(key)]));
  const serverId = pub.owner + ":nicks";
  const textId = "111111111111111111";
  const forumId = "222222222222222222";
  let clock = Math.floor(Date.now() / 1000);
  const send = async (key, kind, tags, content, createdAt = Math.floor(Date.now() / 1000)) => { const event = finalizeEvent({ kind, created_at: createdAt, tags, content }, key); await Promise.any(pool.publish([url], event)); return event; };
  const control = (key, tags, content) => { clock = Math.max(Math.floor(Date.now() / 1000), clock + 1); return send(key, 30078, tags, JSON.stringify(content), clock); };
  const rename = (key, who, nick) => control(key, [["d", "zellous-modnick:" + serverId + ":" + pub[who]], ["s", serverId]], { action: "modnick", pubkey: pub[who], nick });
  await control(keys.owner, [["d", "zellous-roles:" + serverId]], { admins: [pub.admin], mods: [pub.moderator], editors: [] });
  const quiet = { info: () => undefined, warn: () => undefined, error: (message) => console.log("NICK_BRIDGE_ERROR " + message), child: () => quiet };
  const start = async (label) => {
    const dir = mkdtempSync(join(work, label + "-"));
    const config = loadConfig({ DISCORD_TOKEN: "witness-token-never-used", DISCORD_GUILD_ID: "333333333333333333", DISCORD_VOICE_TOKENS: "", BRIDGE_STATE_DIR: dir, ZELLOUS_RELAYS: url, BRIDGE_PRIVATE_KEY_HEX: Buffer.from(generateSecretKey()).toString("hex") });
    const mapping = new MappingStore(new Ledger(join(dir, "ledger.jsonl")));
    mapping.upsertRoom({ roomId: "room-" + textId, discordId: textId, zellousId: "room-" + textId, serverId, guildId: config.discordGuildId, type: "text", parentId: null, position: 0, name: "general", topic: null }, "discord");
    const adapter = new NostrAdapter(config, serverId, quiet, mapping, new BridgeEchoStore(dir));
    const forwarded = [];
    const stop = await adapter.subscribe(async (event) => { if (!event.payload.suppressed && event.operation === "message.create") forwarded.push(event); });
    const side = { publish: (event) => adapter.pool.publish(event), subscribe: (id, filters, onEvent, onEose) => adapter.sidePool.subscribe(id, filters, onEvent, onEose), unsubscribe: (id) => adapter.sidePool.unsubscribe?.(id) };
    const calls = [];
    let next = 900000000000000000n;
    const call = async (_config, method, path, body) => { if (method === "POST") { calls.push(body); next += 1n; return { id: String(next) }; } return path.includes("/threads") ? { threads: [] } : []; };
    const forum = new ForumBridge(config, serverId, quiet, side, () => [forumId], new ForumStore(dir), call, async () => undefined, adapter.names, adapter.textModeration);
    forum.start();
    const close = async () => { forum.stop(); await stop(); await adapter.close(); };
    closers.push(close);
    return { adapter, forwarded, calls, close };
  };
  const live = await start("first");
  await sleep(10000);
  const round = async (session, name, who = "target") => {
    const mark = name + "-" + String(Date.now());
    const chat = await send(keys[who], 42, [["e", channelRoot(serverId, textId), "", "root"]], "chat " + mark);
    await send(keys[who], 11, [["e", channelRoot(serverId, forumId), "", "root"], ["title", "post " + mark]], "body " + mark);
    await sleep(9000);
    const message = session.forwarded.find((item) => item.sourceId === chat.id);
    const post = session.calls.find((body) => JSON.stringify(body).includes(mark) && JSON.stringify(body).includes("post "));
    const text = post ? JSON.stringify(post) : "";
    const named = String(message?.actor.displayName ?? "");
    const known = ["Quiet Corner", "Front Desk", "My Own Name", "After Restart", "no"].find((value) => value !== "no" && text.includes(value));
    const guest = /Zellous guest [0-9a-z]{4}/.exec(text)?.[0];
    return { chat: named, forum: known ?? guest ?? text.slice(0, 200) };
  };
  note("plain", await round(live, "plain"));
  await rename(keys.moderator, "target", "Quiet Corner");
  await sleep(2000);
  note("byModerator", await round(live, "mod"));
  await rename(keys.admin, "target", "Front Desk");
  await sleep(2000);
  note("byAdmin", await round(live, "admin"));
  await rename(keys.stranger, "target", "no");
  await sleep(2000);
  note("forged", await round(live, "forged"));
  await control(keys.target, [["d", "zellous-nick:" + serverId]], { nick: "My Own Name" });
  await sleep(2000);
  live.adapter.names.close();
  live.adapter.names.closed = false;
  note("own", await round(live, "own"));
  await rename(keys.admin, "target", "");
  await control(keys.target, [["d", "zellous-nick:" + serverId]], { nick: "" });
  await rename(keys.admin, "target", "");
  await sleep(2000);
  live.adapter.names.close();
  live.adapter.names.closed = false;
  note("cleared", await round(live, "cleared"));
  await rename(keys.moderator, "admin", "no");
  await sleep(2000);
  note("admin", await round(live, "onadmin", "admin"));
  await rename(keys.moderator, "target", "After Restart");
  await live.close();
  closers.length = 0;
  const again = await start("second");
  await sleep(4000);
  note("restart", await round(again, "restart"));
  judge(result);
  console.log("MODERATOR_NICK_WITNESS_PASS");
} finally {
  for (const close of closers) await close().catch(() => undefined);
  pool.destroy();
  await relay.close?.();
  rmSync(work, { recursive: true, force: true });
}
process.exit(0);
