import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { Ledger } = await import("../../dist/ledger.js");

const FIELDS = ["messageId", "discordId", "zellousEventId", "roomId", "createdAt", "editedAt", "editOf", "replyTo", "threadId", "deleted", "contentVersion"];
const TEXT_KEYS = new Set(["content", "text", "displayName", "custom", "avatarUrl"]);
const whole = (text) => text.slice(0, text.lastIndexOf("\n") + 1);
const lines = (path) => whole(readFileSync(path, "utf8")).split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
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

export const linkIds = (link) => [link.zellousId, link.discordIds.join(), link.channelId, link.origin, link.authorPubkey, link.discordUserId, link.createdAt, link.rootId, link.threadId, link.zellousThread, link.editedAt].join(" ");
