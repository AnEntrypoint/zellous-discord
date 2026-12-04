import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger, ownsState } from "../../src/ledger.js";
import { scrubPayload } from "../../src/ledger-scrub.js";
import { createCanonicalEvent, recordFromEvent } from "../../src/canonical.js";
import { MessageLinks, type MessageLink } from "../../src/live/links.js";
import { MappingStore } from "../../src/mapping.js";
import { SyncEngine } from "../../src/sync/engine.js";
import { MockAdapter } from "../../src/adapters/mock.js";
import { Logger } from "../../src/logger.js";
import { quoteOfCopy } from "../../src/adapters/discord.js";
import type { CanonicalEvent, Operation } from "../../src/types.js";
import { tempDir } from "../tmp.js";

const CANARY = "canarytext";
const message = { messageId: "message-1", discordId: "123456789012345678", zellousEventId: "a".repeat(64), roomId: "room-223456789012345678", author: { source: "discord", sourceUserId: "323456789012345678", bridgePubkey: null, displayName: CANARY + "name", avatarUrl: "https://cdn/" + CANARY }, content: CANARY + " hello", replyTo: "423456789012345678", replyContext: { name: CANARY, text: CANARY + " quoted" }, attachments: [{ name: CANARY + ".png", url: "https://cdn/" + CANARY + ".png", mime: "image/png", size: 3 }], mentionRefs: [{ userId: "1", name: CANARY, avatarUrl: null }], mentions: [CANARY + "who"], createdAt: 5, editedAt: 6, deleted: false, contentVersion: 2, threadId: "523456789012345678" };

function event(operation: Operation, payload: Record<string, unknown>, sourceId = "s1", version = 1): CanonicalEvent {
  return createCanonicalEvent({ schemaVersion: 1, source: "discord", sourceId, operation, version, occurredAt: 10, actor: { source: "discord", sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null }, room: null, payload, suppressionKey: null, tracing: [] });
}

const payloads = (): Array<[Operation, Record<string, unknown>]> => [
  ["message.create", { message }],
  ["message.reaction", { reaction: { discordId: "623456789012345678", userId: "723456789012345678", name: CANARY, avatarUrl: "https://cdn/" + CANARY, emoji: { name: "tada", id: null, animated: false }, removed: false } }],
  ["presence.update", { presence: { userId: "823456789012345678", status: "online", custom: CANARY + " status", muted: false, lastSeen: 1 } }],
  ["room.upsert", { room: { roomId: "room-1", discordId: "1", zellousId: "z1", name: "general chat", topic: "a channel topic", type: "text" } }]
];

test("nothing a person wrote or is called reaches the ledger, and every id stays", () => {
  const path = join(tempDir("hygiene-"), "ledger.jsonl");
  const ledger = new Ledger(path);
  payloads().forEach(([operation, payload], index) => ledger.appendEvent(event(operation, payload, "s" + index), operation));
  const text = readFileSync(path, "utf8");
  assert.ok(!text.includes(CANARY), "text or a name was written");
  for (const kept of ["123456789012345678", "a".repeat(64), "323456789012345678", "423456789012345678", "523456789012345678", "general chat", "a channel topic", "tada"]) assert.ok(text.includes(kept), "lost " + kept);
  const stored = new MappingStore(new Ledger(path)).getMessageByDiscordId(message.discordId);
  assert.deepEqual([stored?.messageId, stored?.zellousEventId, stored?.createdAt, stored?.editedAt, stored?.contentVersion, stored?.deleted, stored?.replyTo], ["message-1", message.zellousEventId, 5, 6, 2, false, message.replyTo]);
});

test("an old ledger is rewritten once, line for line, and reads back the same apart from the text", () => {
  const path = join(tempDir("rewrite-"), "ledger.jsonl");
  const old = payloads().map(([operation, payload], index) => recordFromEvent(event(operation, payload, "s" + index), operation));
  old.push({ ...recordFromEvent(event("message.typing", { eventId: "e", targetId: "t", targetSource: "zellous" }, "s9"), "suppression") });
  writeFileSync(path, old.map((record) => JSON.stringify(record)).join("\n") + "\n", { mode: 0o600 });
  const readOnly = new Ledger(path);
  assert.ok(readFileSync(path, "utf8").includes(CANARY), "only the service rewrites the file");
  assert.equal(readOnly.unscrubbed, 3);
  const rewritten = new Ledger(path, { rewrite: true });
  assert.equal(rewritten.rewritten, 3);
  const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(!readFileSync(path, "utf8").includes(CANARY));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(lines.map((line) => [line.kind, line.eventId, line.idempotencyKey, line.occurredAt, line.version, line.sourceId]), old.map((line) => [line.kind, line.eventId, line.idempotencyKey, line.occurredAt, line.version, line.sourceId]));
  const again = new Ledger(path, { rewrite: true });
  assert.deepEqual([again.unscrubbed, again.rewritten], [0, 0]);
  for (const map of ["seen", "suppressions", "rooms", "roomsByDiscordId", "messagesByDiscordId", "messagesByZellousId"] as const) assert.deepEqual([...again.getState()[map]], [...readOnly.getState()[map]], map);
});

test("a clean payload is left as it is", () => {
  const payload = { checkpoint: 1, source: "discord", version: 3 };
  assert.equal(scrubPayload(payload).payload, payload);
});

test("an unchanged presence update is carried but writes nothing", async () => {
  const path = join(tempDir("presence-"), "ledger.jsonl");
  const ledger = new Ledger(path);
  const applied: string[] = [];
  const zellous = new MockAdapter("zellous", "server", "guild");
  zellous.apply = async (incoming) => { applied.push(incoming.operation); return { ok: true, sourceId: incoming.sourceId, version: incoming.version, suppressed: false }; };
  const engine = new SyncEngine(new MockAdapter("discord", "server", "guild"), zellous, ledger, new MappingStore(ledger), new Logger("error", () => undefined), null as never);
  const presence = (status: string, at: number) => event("presence.update", { presence: { userId: "u", status, lastSeen: at, until: at + 30 } }, "u", at);
  await engine.ingest(presence("online", 1), "discord");
  const lines = () => readFileSync(path, "utf8").trim().split("\n").length;
  assert.equal(lines(), 2);
  await engine.ingest(presence("online", 2), "discord");
  assert.equal(lines(), 2, "an unchanged presence was written");
  assert.equal(applied.length, 2, "an unchanged presence still crosses");
  await engine.ingest(presence("idle", 3), "discord");
  assert.equal(lines(), 4);
  assert.equal(engine.unchangedPresence, 1);
});

test("message links keep ids and signer on disk, and still tell an unchanged edit after a restart", () => {
  const path = join(tempDir("links-"), "message-links.json");
  const link: MessageLink = { zellousId: "z", discordIds: ["d"], channelId: "c", origin: "discord", authorPubkey: "p".repeat(64), discordUserId: "u", name: CANARY, text: CANARY + " body", createdAt: 1 };
  writeFileSync(path, JSON.stringify({ messages: [link], reactions: [] }));
  const first = new MessageLinks(path, "key");
  assert.equal(first.byZellous("z")?.text, CANARY + " body");
  assert.ok(!readFileSync(path, "utf8").includes(CANARY), "an old file keeps its text");
  const reloaded = new MessageLinks(path, "key");
  const stored = reloaded.byDiscord("d")!;
  assert.deepEqual([stored.authorPubkey, stored.discordUserId, stored.channelId, stored.createdAt, stored.name ?? "", stored.text ?? ""], ["p".repeat(64), "u", "c", 1, "", ""]);
  assert.ok(reloaded.sameText(stored, CANARY + " body"));
  assert.ok(!reloaded.sameText(stored, "edited"));
  reloaded.add({ ...stored, zellousId: "z2" });
  assert.ok(new MessageLinks(path, "key").sameText(reloaded.byZellous("z2")!, CANARY + " body"), "rewriting a reloaded link lost its mark");
});

test("a quoted parent is read back from its Discord copy without the bridge's own prefixes", () => {
  assert.deepEqual(quoteOfCopy("Ann", "-# ↪ replying to x: y <url>\nthe words", "zellous"), { name: "Ann", text: "the words" });
  assert.deepEqual(quoteOfCopy("Bridge", "[Zed] the words", "zellous"), { name: "Zed", text: "the words" });
  assert.deepEqual(quoteOfCopy("Ann", "[sic] the words", "discord"), { name: "Ann", text: "[sic] the words" });
});

test("a probe serve reads the state files and rewrites, strips and repairs none of them", () => {
  assert.deepEqual([ownsState({ ZDBRIDGE_PROBE: "1" }), ownsState({})], [false, true]);
  const dir = tempDir("probe-");
  const ledger = join(dir, "ledger.jsonl");
  const links = join(dir, "message-links.json");
  const old = JSON.stringify(recordFromEvent(event("message.create", { message }), "message.create")) + "\n{\"torn";
  const saved = JSON.stringify({ messages: [{ zellousId: "z", discordIds: ["d"], channelId: "c", origin: "discord", authorPubkey: "p", discordUserId: "u", name: CANARY, text: CANARY, createdAt: 1 }], reactions: [] });
  writeFileSync(ledger, old);
  writeFileSync(links, saved);
  new Ledger(ledger, { rewrite: false, repair: false });
  new MessageLinks(links, "key", { upgrade: false });
  assert.equal(readFileSync(ledger, "utf8"), old);
  assert.equal(readFileSync(links, "utf8"), saved);
});
