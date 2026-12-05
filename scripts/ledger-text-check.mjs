import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { Ledger } = await import("../dist/ledger.js");
const { compare, linkIds } = await import("./lib/ledger-compare.mjs");
const { MessageLinks } = await import("../dist/live/links.js");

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
    assert.deepStrictEqual(stored.messages.map(linkIds), saved.messages.map(linkIds), "a message link lost an id or its signer");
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
