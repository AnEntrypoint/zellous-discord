import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendBounded, writeFileAtomic } from "../../src/state-files.js";

test("appendBounded rotates at the byte cap and keeps mode 600", () => {
  const dir = mkdtempSync(join(tmpdir(), "bounded-"));
  const path = join(dir, "diag.jsonl");
  for (let index = 0; index < 20; index += 1) appendBounded(path, "line-" + String(index).padStart(3, "0") + "\n", 50);
  assert.ok(statSync(path).size <= 50);
  assert.ok(existsSync(path + ".1"));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(readFileSync(path, "utf8").includes("line-019"));
});

test("writeFileAtomic leaves no temp file and sets the mode", () => {
  const dir = mkdtempSync(join(tmpdir(), "atomic-"));
  const path = join(dir, "key.json");
  writeFileAtomic(path, "{}");
  assert.equal(readFileSync(path, "utf8"), "{}");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(existsSync(path + ".tmp"), false);
});
