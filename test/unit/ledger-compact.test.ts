import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger.js";
import { compactLedgerFile } from "../../src/ledger-compact.js";
import { makeIdempotencyKey } from "../../src/canonical.js";
import { tempDir } from "../tmp.js";

function message(id: string, content: string) {
  return { messageId: "message-" + id, discordId: "d-" + id, zellousEventId: "z-" + id, roomId: "room-a", author: { source: "discord", sourceUserId: "u", bridgePubkey: null, displayName: "U", avatarUrl: null }, content, createdAt: 1, editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 };
}

test("compaction keeps the state, keeps every idempotency key and shrinks superseded payloads", () => {
  const dir = tempDir("compact-");
  const path = join(dir, "ledger.jsonl");
  const ledger = new Ledger(path);
  for (let version = 1; version <= 5; version += 1) ledger.appendEvent(ledger.basicEvent("discord", "m1", "message.correction", version, { message: { ...message("1", "edit " + String(version)), padding: "x".repeat(2000) } }));
  ledger.appendEvent(ledger.basicEvent("discord", "m2", "message.create", 1, { message: message("2", "second") }));
  ledger.createCheckpoint("discord", 1);
  ledger.createCheckpoint("discord", 7);
  const before = new Ledger(path).getState();
  const result = compactLedgerFile(path);
  assert.ok(result.stubbed >= 4);
  assert.ok(result.bytesAfter < result.bytesBefore / 2);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(result.backup).mode & 0o777, 0o600);
  const after = new Ledger(path).getState();
  assert.deepEqual([...after.seen.keys()].sort(), [...before.seen.keys()].sort());
  assert.deepEqual([...after.messages.entries()], [...before.messages.entries()]);
  assert.deepEqual([...after.checkpoints.entries()], [...before.checkpoints.entries()]);
  assert.equal(after.messages.get("message-1")?.zellousEventId, "z-1");
  assert.equal(after.messages.get("message-1")?.content, "", "the ledger holds no message text");
});

test("createIdentity reuses a legacy suppression-keyed identity record and writes the new operation otherwise", () => {
  const dir = tempDir("identity-");
  const path = join(dir, "ledger.jsonl");
  const ledger = new Ledger(path);
  const legacy = ledger.basicEvent("bridge", "identity-old", "suppression", 1, { identityKey: "identity-old", pubkey: "p1" });
  ledger.appendEvent(legacy, "identity");
  assert.equal(ledger.createIdentity("identity-old", "p1").duplicate, true);
  assert.equal(ledger.createIdentity("identity-" + randomUUID(), "p2").duplicate, false);
  const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[1].operation, "identity");
  assert.equal(makeIdempotencyKey("bridge", "identity-old", "suppression", 1), lines[0].idempotencyKey);
  assert.equal(new Ledger(path).getState().identities.size, 2);
});

test("ledger and bounded append files are created at mode 600", () => {
  const dir = tempDir("mode-");
  const path = join(dir, "ledger.jsonl");
  new Ledger(path).createCheckpoint("discord", 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});
