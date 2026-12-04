import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { Event } from "nostr-tools";
import { watchRemovals, type RemovalSource } from "../../src/live/removals.js";
import { MessageLinks } from "../../src/live/links.js";
import { ZellousWriter } from "../../src/live/zellous-writer.js";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import { discordMessageKey } from "../../src/live/source.js";
import { ForumBridge } from "../../src/forum/bridge.js";
import { ForumStore } from "../../src/forum/store.js";
import { snowflakeMs } from "../../src/forum/events.js";
import { loadConfig } from "../../src/config.js";
import { publicKeyHex } from "../../src/identity.js";
import { Logger } from "../../src/logger.js";
import { ALERT_RULES } from "../../src/alerts.js";
import type { CanonicalEvent, MessageRecord } from "../../src/types.js";
import type { WirePool } from "../../src/wireweave-types.js";
import { tempDir } from "../tmp.js";

const GUILD = "367741339393327104";
const CHANNEL = "805320534370943016";
const THREAD = "1300000000000000000";
const FORUM = "1046993089752993792";
const ann = "123456789012345678";

function rig() {
  const dir = tempDir("zdb-thread-removal-");
  const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: GUILD, DISCORD_VOICE_TOKENS: "", BRIDGE_STATE_DIR: dir });
  const published: Event[] = [];
  const listeners = new Set<(status: { detail?: unknown }) => void>();
  const pool = { publish: (event: Event) => { published.push(event); queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: event.id, state: "sent" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); }, subscribe: () => undefined, unsubscribe: () => undefined } as unknown as WirePool;
  const links = new MessageLinks(join(dir, "message-links.json"));
  const make = () => new ZellousWriter(config, "owner:discord-" + GUILD, pool, new BridgeEchoStore(dir), links, new Logger("error", () => undefined));
  const message = (id: string | null, content: string, extra: Partial<MessageRecord> = {}): MessageRecord => ({ messageId: "message-" + String(id), discordId: id, zellousEventId: null, roomId: "room-" + CHANNEL, author: { source: "discord", sourceUserId: ann, bridgePubkey: null, displayName: "ann", avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1, ...extra });
  const of = (...kinds: number[]) => published.filter((event) => kinds.includes(event.kind));
  const deleted = () => of(5).flatMap((event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => ({ target: tag[1], pubkey: event.pubkey })));
  return { dir, config, pool, links, make, message, of, deleted, published };
}

test("deleting a thread removes its mirrored lines and its notice, also after a restart, and nothing else", async () => {
  const h = rig();
  const writer = h.make();
  await writer.message(h.message("1000000000000000001", "in the channel"), false);
  await writer.message(h.message("1000000000000000002", "🧵 t: inside", { threadId: THREAD }), false);
  await writer.message(h.message(null, "🧵 new thread: secret name", { messageId: "notice-" + THREAD + "-created" }), false);
  const [kept, line, notice] = h.of(42);
  const restarted = h.make();
  assert.equal(restarted.threadRemoved(THREAD), 2);
  const gone = h.deleted();
  assert.deepEqual(gone.map((item) => item.target).sort(), [line.id, notice.id].sort());
  for (const item of gone) assert.equal(item.pubkey, [line, notice].find((event) => event.id === item.target)?.pubkey);
  assert.ok(!gone.some((item) => item.target === kept.id));
  assert.equal(restarted.samples().find((sample) => sample.name === "bridge.thread_removal_copies_last_hour")?.value, 2);
});

test("a deleted forum reply and then the whole post are removed with their author's key, and a deleted thread is not mirrored again", async () => {
  const h = rig();
  const writer = h.make();
  const threads = [{ id: THREAD, name: "post", parent_id: FORUM }];
  const author = { id: ann, username: "ann", bot: false };
  const replies = [{ id: "1300000000000000001", type: 0, content: "reply one", author }, { id: "1300000000000000002", type: 0, content: "reply two", author }];
  const call = async (_config: unknown, _method: string, path: string) => {
    if (path.includes("/threads/active")) return { threads };
    if (path.includes("/threads/archived/public")) return { threads: [], has_more: false };
    if (path.endsWith("/messages/" + THREAD)) return { id: THREAD, type: 0, content: "starter", author };
    if (path.includes("/messages?after=")) return replies.filter((reply) => BigInt(reply.id) > BigInt(path.split("after=")[1].split("&")[0]));
    return null;
  };
  const forum = new ForumBridge(h.config, "owner:discord-" + GUILD, new Logger("error", () => undefined), h.pool, () => [FORUM], new ForumStore(h.dir, snowflakeMs(THREAD)), call as never, async () => undefined);
  forum.copies = { record: (discordId, zellousId, userId, threadId) => writer.copied({ discordId, zellousId, userId, place: threadId, at: Date.now() }), removed: (discordId, threadId) => writer.isRemoved(discordId, threadId) };
  await forum.pollDiscord();
  const post = h.of(11)[0];
  const [one, two] = h.of(1111);
  writer.discordDeleted(replies[0].id);
  assert.deepEqual(h.deleted().map((item) => item.target), [one.id]);
  writer.threadRemoved(THREAD);
  assert.deepEqual(h.deleted().map((item) => item.target).sort(), [one.id, post.id, two.id].sort());
  for (const item of h.deleted()) assert.equal(item.pubkey, publicKeyHex(discordMessageKey(h.config, ann)));
  replies.push({ id: "1300000000000000003", type: 0, content: "late", author });
  await forum.pollDiscord();
  assert.equal(h.of(11, 1111).length, 3);
});

test("raw thread deletions and deletions in uncached channels of this guild become events", async () => {
  const client = new EventEmitter();
  const seen: CanonicalEvent[] = [];
  watchRemovals(client as unknown as RemovalSource, GUILD, async (event) => { seen.push(event); }, (channelId) => channelId === CHANNEL);
  client.emit("raw", { t: "THREAD_DELETE", d: { id: THREAD, guild_id: GUILD } });
  client.emit("raw", { t: "THREAD_DELETE", d: { id: THREAD, guild_id: "999999999999999999" } });
  client.emit("raw", { t: "MESSAGE_DELETE", d: { id: "1000000000000000001", channel_id: CHANNEL, guild_id: GUILD } });
  client.emit("raw", { t: "MESSAGE_DELETE", d: { id: "1000000000000000002", channel_id: THREAD, guild_id: GUILD } });
  client.emit("raw", { t: "MESSAGE_DELETE_BULK", d: { ids: ["1000000000000000003"], channel_id: THREAD, guild_id: GUILD } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen.map((event) => event.payload.thread ?? event.payload.bulk), [{ threadId: THREAD }, { channelId: THREAD, ids: ["1000000000000000002"] }, { channelId: THREAD, ids: ["1000000000000000003"] }]);
});

test("more than 200 copies removed through threads in an hour raises the mass removal alert", () => {
  const rule = ALERT_RULES.find((item) => item.name === "mass_removal")!;
  const sample = (value: number) => [{ at: 0, values: { "bridge.thread_removal_copies_last_hour": value } }];
  assert.equal(rule.firing(sample(200), 0), false);
  assert.equal(rule.firing(sample(201), 0), true);
});
