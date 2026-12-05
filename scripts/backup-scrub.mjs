import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const { backupNames, createBackup, readBackup, restoreBackup, verifyBackup, writeReplacement } = await import("../dist/backup.js");
const { rewriteWithoutText } = await import("../dist/ledger.js");
const { MessageLinks } = await import("../dist/live/links.js");
const { compare, linkIds } = await import("./lib/ledger-compare.mjs");

const LEDGER = "bridge-ledger.jsonl";
const LINKS = "message-links.json";
const sha = (data) => createHash("sha256").update(data).digest("hex");
const wholeLines = (data) => data.subarray(0, data.lastIndexOf(10) + 1);
const records = (data) => data.toString("utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
const holdsText = (links) => links.messages.some((link) => link.name !== undefined || link.text !== undefined);

function strip(work, files, markKey) {
  const changed = new Map();
  const ledger = files.get(LEDGER);
  if (ledger) {
    const path = join(work, LEDGER);
    writeFileSync(path, wholeLines(ledger), { mode: 0o600 });
    if (rewriteWithoutText(path) > 0) changed.set(LEDGER, readFileSync(path));
  }
  const links = files.get(LINKS);
  if (links && holdsText(JSON.parse(links.toString("utf8")))) {
    const path = join(work, LINKS);
    writeFileSync(path, links, { mode: 0o600 });
    new MessageLinks(path, markKey);
    changed.set(LINKS, readFileSync(path));
  }
  return changed;
}

function restoreCheck(candidate, original, files, was, passphrase) {
  const now = verifyBackup(candidate, { passphrase });
  assert.deepStrictEqual([now.files, now.ledgerRecords, now.rooms, now.messages], [was.files, was.ledgerRecords, was.rooms, was.messages], "the stripped copy does not restore the same state");
  const scratch = mkdtempSync(join(tmpdir(), "zdb-scrub-restore-"));
  try {
    assert.equal(restoreBackup(candidate, join(scratch, "data"), passphrase), was.files);
    for (const [path, data] of files) if (path !== LEDGER && path !== LINKS) assert.equal(sha(readFileSync(join(scratch, "data", path))), sha(data), path + " changed");
    if (files.has(LEDGER)) {
      const result = compare(records(wholeLines(files.get(LEDGER))), join(scratch, "data", LEDGER));
      assert.equal(rewriteWithoutText(join(scratch, "data", LEDGER)), 0, "the restored ledger still holds text");
      now.lines = result.lines;
      now.textValuesBefore = result.textValuesBefore;
    }
    if (files.has(LINKS)) {
      const before = JSON.parse(files.get(LINKS).toString("utf8"));
      const after = JSON.parse(readFileSync(join(scratch, "data", LINKS), "utf8"));
      assert.deepStrictEqual(after.messages.map(linkIds), before.messages.map(linkIds), "a message link lost an id or its signer");
      assert.deepStrictEqual(after.reactions, before.reactions);
      assert.ok(!holdsText(after), "the restored message links still hold text");
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return now;
}

export function scrubBackup(dir, { markKey, passphrase, check = restoreCheck }) {
  const files = readBackup(dir, passphrase);
  const was = verifyBackup(dir, { passphrase });
  const work = mkdtempSync(join(tmpdir(), "zdb-scrub-"));
  const candidate = dir + ".scrub";
  try {
    const changed = strip(work, files, markKey);
    if (changed.size === 0) return { changed: [] };
    writeReplacement(dir, candidate, changed, passphrase);
    const result = check(candidate, dir, files, was, passphrase);
    renameSync(dir, dir + ".replaced");
    renameSync(candidate, dir);
    verifyBackup(dir, { passphrase });
    rmSync(dir + ".replaced", { recursive: true, force: true });
    return { changed: [...changed.keys()], lines: result.lines, textValuesBefore: result.textValuesBefore, records: result.ledgerRecords, rooms: result.rooms, messages: result.messages };
  } finally {
    rmSync(candidate, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
}

function selfTest() {
  const work = mkdtempSync(join(tmpdir(), "zdb-scrub-self-"));
  try {
    const state = join(work, "data");
    const backups = join(work, "backups");
    mkdirSync(state);
    writeFileSync(join(state, "bridge-seed.json"), JSON.stringify({ seed: "s" }));
    const record = { kind: "message.create", eventId: "e", source: "discord", sourceId: "s", operation: "message.create", version: 1, idempotencyKey: "k", occurredAt: 1, payload: { message: { messageId: "m", discordId: "d", content: "some words", author: { displayName: "Somebody" } } } };
    writeFileSync(join(state, LEDGER), JSON.stringify(record) + "\n{\"torn");
    writeFileSync(join(state, LINKS), JSON.stringify({ messages: [{ zellousId: "z", discordIds: ["d"], channelId: "c", origin: "discord", authorPubkey: "p", discordUserId: "u", name: "Somebody", text: "some words", createdAt: 1 }], reactions: [] }));
    for (const passphrase of [undefined, "self-test"]) {
      const made = createBackup(state, backups, { passphrase, now: new Date(passphrase ? "2026-01-02T00:00:00Z" : "2026-01-01T00:00:00Z") });
      const before = sha(readFileSync(join(made.dir, "MANIFEST.json")));
      assert.throws(() => scrubBackup(made.dir, { markKey: "k", passphrase, check: () => { throw new Error("restore check refused"); } }), /refused/);
      assert.equal(sha(readFileSync(join(made.dir, "MANIFEST.json"))), before, "a failed check changed the backup");
      assert.deepStrictEqual(scrubBackup(made.dir, { markKey: "k", passphrase }).changed, [LEDGER, LINKS]);
      const files = readBackup(made.dir, passphrase);
      for (const path of [LEDGER, LINKS]) assert.ok(!/some words|Somebody/.test(files.get(path).toString("utf8")), path + " kept text");
      assert.deepStrictEqual(scrubBackup(made.dir, { markKey: "k", passphrase }).changed, []);
    }
    assert.equal(backupNames(backups).length, 2);
    const clean = createBackup(state, backups, { now: new Date("2026-01-03T00:00:00Z") });
    assert.throws(() => restoreCheck(clean.dir, clean.dir, readBackup(clean.dir), verifyBackup(clean.dir), undefined), /still/);
    console.log("BACKUP_SCRUB_SELF_TEST_PASS cases=7");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const { loadConfigFromEnvFile } = await import("../dist/config.js");
  const { bridgeStateKey } = await import("../dist/identity.js");
  const config = loadConfigFromEnvFile();
  const markKey = createHmac("sha256", bridgeStateKey(config)).update("message-links").digest();
  const root = process.env.BACKUP_DIR ?? join(dirname(config.bridgeStateDir), "backups");
  let done = 0;
  for (const name of backupNames(root).reverse()) {
    const result = scrubBackup(join(root, name), { markKey, passphrase: process.env.BACKUP_PASSPHRASE });
    if (result.changed.length > 0) done += 1;
    console.log("BACKUP_SCRUB " + name + " " + JSON.stringify(result));
  }
  console.log("BACKUP_SCRUB_PASS stripped=" + String(done) + " backups=" + String(backupNames(root).length));
}
