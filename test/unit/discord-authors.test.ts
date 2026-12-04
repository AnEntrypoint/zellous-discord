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
import { DiscordAdmission } from "../../src/live/discord-admission.js";
import { removedFromVoice, ZellousRules } from "../../src/live/room-rules.js";
import { withWork } from "../../src/live/work.js";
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

function rig(bridgeKey: Uint8Array | null = null, dir = mkdtempSync(join(tmpdir(), "zdb-authors-"))) {
  let deliver: (event: Event) => void = () => undefined;
  const policyPool = { subscribe: (id: string, _filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void) => { if (id.startsWith("zdb-policy-read")) queueMicrotask(() => { for (const url of ["a", "b", "c"]) onEose?.(url); }); else deliver = onEvent; }, unsubscribe: () => undefined };
  const staff = new StaffDeletions({ serverId: server, relays: 3, pool: policyPool });
  staff.start();
  const published: Event[] = [];
  const listeners = new Set<(status: { detail?: unknown }) => void>();
  const pool = { publish: (event: Event) => { published.push(event); queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: event.id, state: "sent" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); }, subscribe: () => undefined, unsubscribe: () => undefined };
  const echo = new BridgeEchoStore(dir);
  const config = { bridgeStateDir: dir, mentionMap: new Map<string, string>() } as Config;
  const writer = new ZellousWriter(config, server, pool as never, echo, new MessageLinks(null), { info: () => undefined, warn: () => undefined } as never);
  const blocked: string[] = [];
  const admission = new DiscordAdmission({ serverId: server, store: staff.policyStore(), signer: () => bridgeKey, publish: async (event) => { published.push(event); return true; }, log: () => undefined });
  const authors = new DiscordAuthors({ serverId: server, store: staff.policyStore(), read: () => staff.reads.hasRead(), blocked: (_pubkey, route, reason) => blocked.push(route + ":" + reason), admission, waitMs: 2000, memory: echo.pacing("discord") });
  const zellous = new ZellousRules({ serverId: server, state: () => staff.policyStore().state(server), read: () => staff.reads.hasRead(), blocked: () => undefined, waitMs: 2000, memory: echo.pacing("zellous") });
  writer.authors = authors;
  const send = (userId: string, id: string, content: string, correction = false) => writer.message({ messageId: "message-" + id, discordId: id, zellousEventId: null, roomId: "room-" + channel, author: { source: "discord", sourceUserId: userId, bridgePubkey: null, displayName: userId, avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 } as MessageRecord, correction);
  const carried = () => published.filter((event) => event.kind === 42).map((event) => event.content);
  const derived = (userId: string) => publicKeyHex(writer.keyFor(userId));
  return { staff, writer, authors, admission, zellous, published, blocked, send, carried, derived, deliver: (event: Event) => deliver(event), settle: () => new Promise((resolve) => setTimeout(resolve, 60)), dir, stop: () => { staff.close(); }, close: () => { staff.close(); rmSync(dir, { recursive: true, force: true }); } };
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

const allowing = { decide: () => ({ allow: true, reason: "ok", until: null }), state: () => policy.createState(server) };

test("messages wait for the first policy read, and not for ever", async () => {
  let read = false;
  const quick = new DiscordAuthors({ serverId: server, store: allowing, read: () => read, blocked: () => undefined, waitMs: 5000 });
  const began = Date.now();
  setTimeout(() => { read = true; }, 150);
  await quick.settled();
  assert.ok(Date.now() - began >= 140 && Date.now() - began < 2000);
  const never = new DiscordAuthors({ serverId: server, store: allowing, read: () => false, blocked: () => undefined, waitMs: 200 });
  await never.settled();
  assert.equal(never.refused("a".repeat(64), channel, "message"), null);
  assert.equal(never.report().judgedUnread, 1);
});

function rules(body: Record<string, unknown>): Event {
  clock += 1;
  return finalizeEvent({ kind: 30078, created_at: clock, tags: [["d", "zellous-rules:" + server], ["s", server]], content: JSON.stringify(body) }, owner);
}

function bridgeMember(pubkey: string): Event {
  clock += 1;
  return finalizeEvent({ kind: 30078, created_at: clock, tags: [["d", "zellous-member:" + server + ":" + pubkey], ["s", server]], content: JSON.stringify({ roles: ["bridge"] }) }, owner);
}

function said(key: Uint8Array, content: string, tags: string[][] = [], at = Math.floor(Date.now() / 1000)): Event {
  return finalizeEvent({ kind: 42, created_at: at, tags: [["e", "f".repeat(64), "", "root"], ...tags], content }, key);
}

const admitted = (state: ReturnType<typeof policy.createState>, pubkey: string) => state.admitted.has(pubkey);

test("under join screening the Bridge role admits a Discord author before carrying them, and unadmitted Zellous people stay out of Discord", async () => {
  const bridge = generateSecretKey();
  const r = rig(bridge);
  await r.authors.settled();
  r.deliver(bridgeMember(getPublicKey(bridge)));
  r.deliver(rules({ screening: { since: clock - 5 } }));
  await r.settle();
  const stranger = generateSecretKey();
  assert.equal(r.zellous.refused(said(stranger, "let me in"), channel, "message"), "not-admitted");
  assert.equal(r.zellous.refused(said(stranger, "from before screening", [], clock - 600), channel, "message"), null);
  assert.ok(removedFromVoice(r.staff.policyStore().decide(server, getPublicKey(stranger), "voice-join").reason), "an unadmitted voice is not carried");
  assert.ok(!removedFromVoice(r.staff.policyStore().decide(server, server.split(":")[0], "voice-join").reason));
  await r.send(author, "1000000000000000031", "hello");
  const record = r.published.find((event) => event.kind === 30078 && event.pubkey === getPublicKey(bridge));
  assert.ok(record, "the bridge key signed an admission");
  assert.deepEqual(r.carried(), ["hello"]);
  assert.ok(admitted(r.staff.policyStore().state(server), r.derived(author)), "the pinned engine accepts the bridge's admission");
  assert.equal(r.admission.admitted, 1);
  r.writer.reaction({ discordId: "1000000000000000031", userId: bystander, name: "b", avatarUrl: null, emoji: { id: null, name: "👍" }, removed: false } as never);
  await r.settle();
  assert.equal(r.published.filter((event) => event.kind === 7).length, 1);
  assert.equal(r.admission.admitted, 2);
  r.close();
});

test("a Discord author staff refused is not admitted again, and without a key that may admit nothing is carried", async () => {
  const bridge = generateSecretKey();
  const r = rig(bridge);
  await r.authors.settled();
  r.deliver(bridgeMember(getPublicKey(bridge)));
  r.deliver(rules({ screening: { since: clock - 5 } }));
  r.deliver(moderation("admit", r.derived(author), { admitted: false }));
  await r.settle();
  await r.send(author, "1000000000000000041", "let me back");
  assert.deepEqual(r.carried(), []);
  assert.equal(r.published.filter((event) => event.pubkey === getPublicKey(bridge)).length, 0);
  assert.deepEqual(r.blocked, ["message:not-admitted"]);
  r.close();
  const unable = rig(generateSecretKey());
  await unable.authors.settled();
  unable.deliver(rules({ screening: { since: clock - 5 } }));
  await unable.settle();
  await unable.send(author, "1000000000000000042", "no key");
  assert.deepEqual(unable.carried(), []);
  assert.equal(unable.admission.failed, 1);
  unable.close();
});

test("a verification level is met by work on Discord messages and demanded of Zellous ones", async () => {
  const r = rig();
  await r.authors.settled();
  r.deliver(rules({ verification: 2, verificationSince: clock - 5 }));
  await r.settle();
  await r.send(author, "1000000000000000051", "worked for");
  const event = r.published.find((item) => item.kind === 42) as Event;
  const state = r.staff.policyStore().state(server);
  assert.ok(event.tags.some((tag) => tag[0] === "nonce" && tag[2] === "14"));
  assert.equal(policy.workMissing(state, event.pubkey, "room-" + channel, event.id, event.created_at), false);
  const person = generateSecretKey();
  let plain = said(person, "no work");
  for (let n = 0; policy.workDone(plain.id, 14); n += 1) plain = said(person, "no work " + n);
  assert.equal(r.zellous.refused(plain, channel, "message"), "proof-of-work");
  assert.equal(r.zellous.refused(await withWork(said(person, "did the work"), person, 14), channel, "message"), null);
  assert.equal(r.zellous.refused(said(owner, "owner owes none"), channel, "message"), null);
  r.close();
});

test("slowmode holds a Zellous person's too-soon message back from Discord", async () => {
  const r = rig();
  await r.authors.settled();
  r.deliver(rules({ slowmode: { ["room-" + channel]: 60 }, slowmodeSince: { ["room-" + channel]: clock - 500 } }));
  await r.settle();
  const person = generateSecretKey();
  const now = Math.floor(Date.now() / 1000);
  const judge = (event: Event) => r.zellous.refused(event, channel, "message");
  const first = said(person, "one", [], now - 200);
  const quick = said(person, "two", [], now - 180);
  assert.equal(judge(first), null);
  assert.equal(judge(quick), "slowmode");
  assert.equal(judge(said(person, "three, too soon after the refused one", [], now - 130)), "slowmode");
  assert.equal(judge(first), null);
  assert.equal(judge(said(person, "an edit is not a post", [["edit", first.id, String(first.created_at)]], now - 129)), null);
  assert.equal(judge(said(person, "four", [], now - 10)), null);
  assert.equal(judge(said(generateSecretKey(), "someone else", [], now - 10)), null);
  r.close();
});

test("slowmode and burst history is still there after a restart, on both sides", async () => {
  const set = rules({ slowmode: { ["room-" + channel]: 600 }, slowmodeSince: { ["room-" + channel]: clock - 500 } });
  const person = generateSecretKey();
  const now = Math.floor(Date.now() / 1000);
  const first = rig();
  await first.authors.settled();
  first.deliver(set);
  await first.settle();
  assert.equal(first.zellous.refused(said(person, "before the restart", [], now - 100), channel, "message"), null);
  await first.send(author, "1000000000000000031", "before the restart");
  assert.deepEqual(first.carried(), ["before the restart"]);
  first.stop();
  const second = rig(null, first.dir);
  await second.authors.settled();
  second.deliver(set);
  await second.settle();
  assert.equal(second.zellous.refused(said(person, "right after it", [], now - 50), channel, "message"), "slowmode");
  await second.send(author, "1000000000000000032", "right after it");
  assert.deepEqual(second.carried(), []);
  assert.deepEqual(second.blocked, ["message:slowmode"]);
  second.close();
});

test("auto moderation that deletes is not carried either way, and one that only flags is", async () => {
  const r = rig();
  await r.authors.settled();
  r.deliver(rules({ automod: { words: ["badword"], action: "delete", burst: { count: 2, seconds: 60 }, since: clock - 500 } }));
  await r.settle();
  const person = generateSecretKey();
  const judge = (content: string) => r.zellous.refused(said(person, content), channel, "message");
  assert.equal(judge("a BadWord here"), "automod-word");
  assert.equal(judge("fine"), null);
  assert.equal(judge("third inside the minute"), "automod-burst");
  assert.equal(r.zellous.refused(said(generateSecretKey(), "badword in a forum"), channel, "forum-post"), "automod-word");
  await r.send(author, "1000000000000000061", "badword from discord");
  await r.send(author, "1000000000000000062", "clean from discord");
  await r.send(author, "1000000000000000062", "edited to badword", true);
  assert.deepEqual(r.carried(), ["clean from discord"]);
  assert.deepEqual(r.authors.report().byReason, { "automod-word": 2 });
  r.deliver(rules({ automod: { words: ["badword"], action: "flag", since: clock - 500 } }));
  await r.settle();
  assert.equal(judge("badword, only flagged"), null);
  r.close();
});
