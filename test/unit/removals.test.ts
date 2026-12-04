import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "nostr-tools";
import { Events } from "discord.js";
import { watchRemovals, type RemovalSource } from "../../src/live/removals.js";
import { MessageLinks } from "../../src/live/links.js";
import { DELETION_TARGETS, ZellousWriter } from "../../src/live/zellous-writer.js";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import type { Config } from "../../src/config.js";
import type { CanonicalEvent, MessageRecord } from "../../src/types.js";
import type { WirePool } from "../../src/wireweave-types.js";
import { tempDir } from "../tmp.js";

const GUILD = "367741339393327104";
const CHANNEL = "805320534370943016";
const ann = "123456789012345678";
const bo = "223456789012345678";
const id = (index: number): string => String(1000000000000000000n + BigInt(index));

function rig() {
  const dir = tempDir("zdb-removals-");
  const published: Event[] = [];
  const listeners = new Set<(status: { detail?: unknown }) => void>();
  const pool = { publish: (event: Event) => { published.push(event); queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: event.id, state: "sent" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); } } as unknown as WirePool;
  const links = new MessageLinks(join(dir, "message-links.json"));
  const writer = new ZellousWriter({ bridgeStateDir: dir, mentionMap: new Map<string, string>() } as Config, "server", pool, new BridgeEchoStore(dir), links, { info: () => undefined, warn: () => undefined } as never);
  const message = (discordId: string, userId: string, content: string): MessageRecord => ({ messageId: "message-" + discordId, discordId, zellousEventId: null, roomId: "room-" + CHANNEL, author: { source: "discord", sourceUserId: userId, bridgePubkey: null, displayName: "n" + userId.slice(0, 2), avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 });
  const of = (kind: number) => published.filter((event) => event.kind === kind);
  const targets = (event: Event) => event.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]);
  return { dir, writer, links, message, of, targets };
}

test("a bulk deletion removes every bridged copy with one signed deletion per author", async () => {
  const { dir, writer, links, message, of, targets } = rig();
  try {
    await writer.message(message(id(1), ann, "one"), false);
    await writer.message(message(id(2), bo, "two"), false);
    await writer.message(message(id(3), ann, "three"), false);
    await writer.message(message(id(4), ann, "stays"), false);
    const chat = of(42);
    assert.equal(writer.discordRemoved([id(1), id(2), id(3), id(99)]), 3);
    const deletions = of(5);
    assert.equal(deletions.length, 2);
    for (const deletion of deletions) for (const target of targets(deletion)) assert.equal(chat.find((event) => event.id === target)?.pubkey, deletion.pubkey);
    assert.deepEqual(deletions.flatMap(targets).sort(), [chat[0].id, chat[1].id, chat[2].id].sort());
    assert.ok(links.byDiscord(id(4)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a large purge is split so no deletion names more than the cap", async () => {
  const { dir, writer, message, of, targets } = rig();
  try {
    const ids = Array.from({ length: DELETION_TARGETS + 5 }, (_, index) => id(index + 1));
    for (const discordId of ids) await writer.message(message(discordId, ann, "raid " + discordId), false);
    writer.discordRemoved(ids);
    assert.deepEqual(of(5).map((event) => targets(event).length), [DELETION_TARGETS, 5]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a deletion that arrives before the message is bridged keeps it out", async () => {
  const { dir, writer, links, message, of } = rig();
  try {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    writer.authors = { prepare: () => held, refused: () => null, unadmitted: () => false, work: () => 0 } as never;
    const pending = writer.message(message(id(1), ann, "purged while waiting"), false);
    writer.discordRemoved([id(1)]);
    release();
    await pending;
    await writer.message(message(id(1), ann, "late edit"), true);
    assert.equal(of(42).length, 0);
    assert.equal(links.byDiscord(id(1)), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an edit in flight cannot bring a deleted message back", async () => {
  const { dir, writer, message, of, targets } = rig();
  try {
    await writer.message(message(id(1), ann, "first"), false);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    writer.authors = { prepare: () => held, refused: () => null, unadmitted: () => false, work: () => 0 } as never;
    const pending = writer.message(message(id(1), ann, "second"), true);
    writer.discordDeleted(id(1));
    release();
    await pending;
    assert.equal(of(42).length, 1);
    assert.deepEqual(of(5).flatMap(targets), [of(42)[0].id]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("clearing one emoji removes only that emoji and clearing all removes the rest", async () => {
  const { dir, writer, links, message, of, targets } = rig();
  try {
    await writer.message(message(id(1), ann, "target"), false);
    const react = (userId: string, name: string) => writer.reaction({ discordId: id(1), channelId: CHANNEL, userId, name: "x", avatarUrl: null, emoji: { name, id: null, animated: false }, removed: false });
    await react(ann, "👍");
    await react(bo, "👍");
    await react(bo, "🎉");
    const sent = of(7);
    assert.equal(writer.reactionsCleared(id(1), { name: "👍", id: null }), 2);
    assert.deepEqual(of(5).flatMap(targets).sort(), [sent[0].id, sent[1].id].sort());
    assert.equal(writer.reactionsCleared(id(1), null), 1);
    assert.equal(links.counts().reactions, 0);
    for (const deletion of of(5)) for (const target of targets(deletion)) assert.equal(sent.find((event) => event.id === target)?.pubkey, deletion.pubkey);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("gateway bulk deletes and reaction clears of this guild become events and others are ignored", async () => {
  const client = new EventEmitter();
  const seen: CanonicalEvent[] = [];
  watchRemovals(client as unknown as RemovalSource, GUILD, async (event) => { seen.push(event); });
  client.emit(Events.MessageBulkDelete, new Map([[id(2), {}], [id(1), {}]]), { id: CHANNEL, guildId: GUILD });
  client.emit(Events.MessageBulkDelete, new Map([[id(3), {}]]), { id: CHANNEL, guildId: "999999999999999999" });
  client.emit(Events.MessageReactionRemoveAll, { id: id(1), guildId: GUILD });
  client.emit(Events.MessageReactionRemoveAll, { id: id(1), guildId: null });
  client.emit(Events.MessageReactionRemoveEmoji, { message: { id: id(2), guildId: GUILD }, emoji: { name: "🎉", id: null } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen.map((event) => event.operation), ["message.delete", "message.reaction", "message.reaction"]);
  assert.deepEqual(seen[0].payload.bulk, { channelId: CHANNEL, ids: [id(1), id(2)] });
  assert.deepEqual(seen[2].payload.cleared, { discordId: id(2), emoji: { name: "🎉", id: null } });
});
