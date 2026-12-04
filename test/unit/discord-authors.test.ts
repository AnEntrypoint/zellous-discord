import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event, Filter } from "nostr-tools";
import { policy } from "wireweave";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import { DiscordAuthors } from "../../src/live/discord-authors.js";
import { MessageLinks } from "../../src/live/links.js";
import { StaffDeletions } from "../../src/live/staff-deletions.js";
import { ZellousWriter } from "../../src/live/zellous-writer.js";
import { publicKeyHex } from "../../src/identity.js";
import type { Config } from "../../src/config.js";
import type { MessageRecord } from "../../src/types.js";

const owner = generateSecretKey();
const server = getPublicKey(owner) + ":test";
const channel = "805320534370943016";
const author = "400000000000000001";
const bystander = "400000000000000002";
let clock = Math.floor(Date.now() / 1000) - 100;

function moderation(ns: string, target: string, body: Record<string, unknown> = {}): Event {
  clock += 1;
  return finalizeEvent({ kind: 30078, created_at: clock, tags: [["d", "zellous-" + ns + ":" + server + ":" + target], ["s", server]], content: JSON.stringify(body) }, owner);
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "zdb-authors-"));
  let deliver: (event: Event) => void = () => undefined;
  const policyPool = { subscribe: (id: string, _filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void) => { if (id.startsWith("zdb-policy-read")) queueMicrotask(() => { for (const url of ["a", "b", "c"]) onEose?.(url); }); else deliver = onEvent; }, unsubscribe: () => undefined };
  const staff = new StaffDeletions({ serverId: server, relays: 3, pool: policyPool });
  staff.start();
  const published: Event[] = [];
  const listeners = new Set<(status: { detail?: unknown }) => void>();
  const pool = { publish: (event: Event) => { published.push(event); queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: event.id, state: "sent" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); }, subscribe: () => undefined, unsubscribe: () => undefined };
  const config = { bridgeStateDir: dir, mentionMap: new Map<string, string>() } as Config;
  const writer = new ZellousWriter(config, server, pool as never, new BridgeEchoStore(dir), new MessageLinks(null), { info: () => undefined, warn: () => undefined } as never);
  const blocked: string[] = [];
  const pace = (pubkey: string, name: string) => { const state = staff.policyStore().state(server); const seconds = policy.slowmodeFor(state, pubkey, name); return seconds > 0 ? { seconds, since: policy.slowmodeOf(state, name)?.since ?? 0 } : null; };
  const authors = new DiscordAuthors({ serverId: server, store: staff.policyStore(), read: () => staff.reads.hasRead(), blocked: (_pubkey, route, reason) => blocked.push(route + ":" + reason), pace, waitMs: 2000 });
  writer.authors = authors;
  const send = (userId: string, id: string, content: string, correction = false) => writer.message({ messageId: "message-" + id, discordId: id, zellousEventId: null, roomId: "room-" + channel, author: { source: "discord", sourceUserId: userId, bridgePubkey: null, displayName: userId, avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 } as MessageRecord, correction);
  const carried = () => published.filter((event) => event.kind === 42).map((event) => event.content);
  const derived = (userId: string) => publicKeyHex(writer.keyFor(userId));
  return { staff, writer, authors, published, blocked, send, carried, derived, deliver: (event: Event) => deliver(event), settle: () => new Promise((resolve) => setTimeout(resolve, 60)), close: () => { staff.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a banned or timed out Discord author is not carried into Zellous, and is again once lifted", async () => {
  const r = rig();
  await r.authors.settled();
  await r.send(author, "1000000000000000001", "before");
  r.deliver(moderation("ban", r.derived(author)));
  await r.settle();
  await r.send(author, "1000000000000000002", "while banned");
  await r.send(author, "1000000000000000001", "edit while banned", true);
  const reactionsBefore = r.published.filter((event) => event.kind === 7).length;
  r.writer.reaction({ discordId: "1000000000000000001", userId: author, name: "n", avatarUrl: null, emoji: { id: null, name: "👍" }, removed: false } as never);
  assert.equal(r.published.filter((event) => event.kind === 7).length, reactionsBefore);
  await r.send(bystander, "1000000000000000003", "bystander");
  r.deliver(moderation("unban", r.derived(author)));
  await r.settle();
  await r.send(author, "1000000000000000004", "after unban");
  r.deliver(moderation("timeout", r.derived(author), { expiry: Math.floor(Date.now() / 1000) + 600 }));
  await r.settle();
  await r.send(author, "1000000000000000005", "while timed out");
  assert.deepEqual(r.carried(), ["before", "bystander", "after unban"]);
  assert.deepEqual(r.blocked, ["message:banned", "edit:banned", "reaction:banned", "message:timed-out"]);
  assert.deepEqual(r.authors.report().byReason, { banned: 3, "timed-out": 1 });
  r.close();
});

test("slowmode set by the owner holds a too-soon Discord message back, and its edit too", async () => {
  const r = rig();
  await r.authors.settled();
  clock += 1;
  r.deliver(finalizeEvent({ kind: 30078, created_at: clock, tags: [["d", "zellous-rules:" + server], ["s", server]], content: JSON.stringify({ slowmode: { ["room-" + channel]: 600 }, slowmodeSince: { ["room-" + channel]: clock - 10 } }) }, owner));
  await r.settle();
  await r.send(author, "1000000000000000021", "first");
  await r.send(author, "1000000000000000022", "too soon");
  await r.send(author, "1000000000000000022", "too soon, edited", true);
  await r.send(author, "1000000000000000021", "first, edited", true);
  await r.send(bystander, "1000000000000000023", "someone else");
  assert.deepEqual(r.carried(), ["first", "first, edited", "someone else"]);
  assert.deepEqual(r.authors.report().byReason, { slowmode: 1 });
  r.close();
});

test("a refused author still has a Discord deletion carried", async () => {
  const r = rig();
  await r.authors.settled();
  await r.send(author, "1000000000000000011", "to delete");
  r.deliver(moderation("ban", r.derived(author)));
  await r.settle();
  r.writer.discordDeleted("1000000000000000011");
  assert.equal(r.published.filter((event) => event.kind === 5).length, 1);
  r.close();
});

test("messages wait for the first policy read, and not for ever", async () => {
  let read = false;
  const quick = new DiscordAuthors({ serverId: server, store: { decide: () => ({ allow: true, reason: "ok", until: null }) }, read: () => read, blocked: () => undefined, waitMs: 5000 });
  const began = Date.now();
  setTimeout(() => { read = true; }, 150);
  await quick.settled();
  assert.ok(Date.now() - began >= 140 && Date.now() - began < 2000);
  const never = new DiscordAuthors({ serverId: server, store: { decide: () => ({ allow: true, reason: "ok", until: null }) }, read: () => false, blocked: () => undefined, waitMs: 200 });
  await never.settled();
  assert.equal(never.refused("a".repeat(64), channel, "message"), null);
  assert.equal(never.report().judgedUnread, 1);
});
