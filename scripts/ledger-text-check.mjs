import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { Ledger } = await import("../dist/ledger.js");
const { MessageLinks } = await import("../dist/live/links.js");

const FIELDS = ["messageId", "discordId", "zellousEventId", "roomId", "createdAt", "editedAt", "editOf", "replyTo", "threadId", "deleted", "contentVersion"];
const TEXT_KEYS = new Set(["content", "text", "displayName", "custom", "avatarUrl"]);
const lines = (path) => readFileSync(path, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
const header = (record) => [record.kind, record.eventId, record.source, record.sourceId, record.operation, record.version, record.idempotencyKey, record.occurredAt].join(" ");

function strings(value, key, out, inside = false) {
  if (typeof value === "string") { if (!inside && TEXT_KEYS.has(key) && value) out.push(value); return; }
  if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) strings(item, Array.isArray(value) ? key : name, out, inside || name === "room" || name === "emoji");
}

function expected(records) {
  const state = { seen: new Map(), rooms: new Map(), messages: new Map(), byDiscord: new Map(), byZellous: new Map(), suppressions: new Map(), identities: new Map(), checkpoints: new Map(), presence: new Map(), voice: new Map() };
  for (const record of records) {
    const p = record.payload;
    state.seen.set(record.idempotencyKey, record.eventId);
    if (p.room) state.rooms.set(p.room.roomId, p.room);
    if (p.message) {
      state.messages.set(p.message.messageId, FIELDS.map((field) => p.message[field]));
      if (p.message.discordId) state.byDiscord.set(p.message.discordId, p.message.messageId);
      if (p.message.zellousEventId) state.byZellous.set(p.message.zellousEventId, p.message.messageId);
    }
    if (p.presence) state.presence.set(p.presence.userId, p.presence.status);
    if (p.voice) state.voice.set(p.voice.voiceId, p.voice.channelId);
    if (record.kind === "suppression") state.suppressions.set(record.eventId, p);
    if (p.identityKey && p.pubkey) state.identities.set(p.identityKey, p.pubkey);
    if (p.source && typeof p.version === "number") state.checkpoints.set(p.source, p.version);
  }
  return state;
}

export function compare(before, rewrittenPath) {
  const after = lines(rewrittenPath);
  assert.equal(after.length, before.length, "line count changed");
  before.forEach((record, index) => assert.equal(header(after[index]), header(record), "line " + (index + 1) + " lost an id, time or kind"));
  const want = expected(before);
  const state = new Ledger(rewrittenPath).getState();
  const same = (name, got, wanted) => assert.deepStrictEqual([...got], [...wanted], name + " differs after the rewrite");
  same("idempotency keys", state.seen, want.seen);
  same("rooms", state.rooms, want.rooms);
  same("messages", [...state.messages].map(([id, message]) => [id, FIELDS.map((field) => message[field])]), want.messages);
  same("messages by discord id", state.messagesByDiscordId, want.byDiscord);
  same("messages by zellous id", state.messagesByZellousId, want.byZellous);
  same("suppressions", state.suppressions, want.suppressions);
  same("identities", state.identities, want.identities);
  same("checkpoints", state.checkpoints, want.checkpoints);
  same("presence status", [...state.presence].map(([id, presence]) => [id, presence.status]), want.presence);
  same("voice", [...state.voice].map(([id, voice]) => [id, voice.channelId]), want.voice);
  const written = [];
  for (const record of before) strings(record.payload, "", written);
  const originals = new Set(written.filter((value) => value.length >= 4));
  const left = [];
  for (const record of after) strings(record.payload, "", left);
  assert.equal(left.filter((value) => originals.has(value)).length, 0, "text, a name or an avatar is still in the ledger");
  return { lines: after.length, textValuesBefore: written.length, textValuesAfter: left.length, rooms: state.rooms.size, messages: state.messages.size, suppressions: state.suppressions.size, identities: state.identities.size, checkpoints: state.checkpoints.size, keys: state.seen.size };
}

function main(stateDir) {
  const work = mkdtempSync(join(tmpdir(), "zdb-ledger-check-"));
  try {
    const copy = join(work, "bridge-ledger.jsonl");
    copyFileSync(join(stateDir, "bridge-ledger.jsonl"), copy);
    chmodSync(copy, 0o600);
    const text = readFileSync(copy, "utf8");
    const whole = text.slice(0, text.lastIndexOf("\n") + 1);
    const before = whole.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    writeFileSync(copy, whole, { mode: 0o600 });
    const bytesBefore = statSync(copy).size;
    const rewritten = new Ledger(copy, { rewrite: true }).rewritten;
    const result = compare(before, copy);
    const again = new Ledger(copy, { rewrite: true });
    assert.equal(again.rewritten, 0, "a second start rewrote again");
    const linksPath = join(work, "message-links.json");
    copyFileSync(join(stateDir, "message-links.json"), linksPath);
    const saved = JSON.parse(readFileSync(linksPath, "utf8"));
    new MessageLinks(linksPath, "check");
    const stored = JSON.parse(readFileSync(linksPath, "utf8"));
    const ids = (link) => [link.zellousId, link.discordIds.join(), link.channelId, link.origin, link.authorPubkey, link.discordUserId, link.createdAt, link.rootId, link.threadId, link.zellousThread, link.editedAt].join(" ");
    assert.deepStrictEqual(stored.messages.map(ids), saved.messages.map(ids), "a message link lost an id or its signer");
    assert.deepStrictEqual(stored.reactions, saved.reactions);
    assert.ok(stored.messages.every((link) => link.name === undefined && link.text === undefined), "message links still hold text or names");
    if (process.argv.includes("--clean")) {
      assert.equal(result.textValuesBefore, 0, "the live ledger holds text, names or avatars");
      assert.ok(saved.messages.every((link) => link.name === undefined && link.text === undefined), "the live message links hold text or names");
    }
    console.log("LEDGER_TEXT_CHECK_PASS " + JSON.stringify({ ...result, rewritten, bytesBefore, bytesAfter: statSync(copy).size, links: stored.messages.length, reactions: stored.reactions.length }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function selfTest() {
  const work = mkdtempSync(join(tmpdir(), "zdb-ledger-self-"));
  try {
    const path = join(work, "ledger.jsonl");
    const record = { kind: "message.create", eventId: "e", source: "discord", sourceId: "s", operation: "message.create", version: 1, idempotencyKey: "k", occurredAt: 1, payload: { message: { messageId: "m", discordId: "d", content: "some words", author: { displayName: "Somebody" } } } };
    writeFileSync(path, JSON.stringify(record) + "\n");
    assert.throws(() => compare([record], path), /still in the ledger/);
    const clean = { ...record, payload: { message: { messageId: "m", discordId: "d", content: "", author: { displayName: "" } } } };
    writeFileSync(path, JSON.stringify(clean) + "\n");
    compare([record], path);
    writeFileSync(path, JSON.stringify({ ...clean, occurredAt: 2 }) + "\n");
    assert.throws(() => compare([record], path), /lost an id/);
    writeFileSync(path, JSON.stringify({ ...clean, payload: { message: { messageId: "m" } } }) + "\n");
    assert.throws(() => compare([record], path), /differs/);
    console.log("LEDGER_TEXT_CHECK_SELF_TEST_PASS cases=4");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const { loadConfigFromEnvFile } = await import("../dist/config.js");
  main(loadConfigFromEnvFile().bridgeStateDir);
}
