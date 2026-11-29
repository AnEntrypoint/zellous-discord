import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../../src/ledger.js";

test("a ledger larger than the read chunk loads every record and survives multibyte text across chunk edges", () => {
  const dir = mkdtempSync(join(tmpdir(), "stream-"));
  const path = join(dir, "ledger.jsonl");
  const ledger = new Ledger(path);
  const big = "é".repeat(5000);
  for (let index = 0; index < 400; index += 1) ledger.appendEvent(ledger.basicEvent("discord", "c" + String(index), "checkpoint", index + 1, { source: "s" + String(index % 3), version: index, note: big }));
  assert.ok(statSync(path).size > 1024 * 1024 * 2);
  const reopened = new Ledger(path);
  assert.equal(reopened.getState().seen.size, 400);
  assert.equal(reopened.getState().checkpoints.get("s0"), 399);
});

test("a ledger whose last line has no newline and a torn tail loads and truncates exactly", () => {
  const dir = mkdtempSync(join(tmpdir(), "stream-"));
  const path = join(dir, "ledger.jsonl");
  const ledger = new Ledger(path);
  ledger.createCheckpoint("discord", 1);
  const good = readFileSync(path, "utf8");
  appendFileSync(path, '{"idem');
  const reopened = new Ledger(path);
  assert.equal(readFileSync(path, "utf8"), good);
  assert.equal(reopened.getState().checkpoints.get("discord"), 1);
  writeFileSync(path, good.trimEnd());
  assert.equal(new Ledger(path).getState().checkpoints.get("discord"), 1);
});
