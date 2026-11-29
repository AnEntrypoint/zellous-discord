import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupNames, backupStatus, createBackup, readBackup, restoreBackup, runBackupCycle, verifyBackup } from "../../src/backup.js";
import { Ledger } from "../../src/ledger.js";

function state(): string {
  const dir = mkdtempSync(join(tmpdir(), "zdb-state-"));
  writeFileSync(join(dir, "bridge-seed.json"), JSON.stringify({ seedHex: "ab".repeat(32) }), { mode: 0o600 });
  const ledger = new Ledger(join(dir, "bridge-ledger.jsonl"));
  ledger.createCheckpoint("discord", 1);
  ledger.createCheckpoint("discord", 2);
  writeFileSync(join(dir, "forum-map.json"), JSON.stringify({ threads: {} }));
  writeFileSync(join(dir, "voice-diag.jsonl"), "noise");
  writeFileSync(join(dir, "bridge-ledger.jsonl.pre-compact"), "old");
  mkdirSync(join(dir, "voice-bridge"));
  writeFileSync(join(dir, "voice-bridge", "wireweave-storage.json"), JSON.stringify({ k: 1 }));
  writeFileSync(join(dir, ".env"), "DISCORD_TOKEN=must-never-be-backed-up");
  return dir;
}

test("a backup holds the identity, ledger and peer state, never logs, compaction leftovers or .env, at mode 600", () => {
  const dir = state();
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  const result = createBackup(dir, out, { now: new Date("2026-11-29T22:00:00Z") });
  assert.equal(backupNames(out)[0], "20261129T220000Z");
  const names = readdirSync(result.dir);
  assert.ok(names.includes("MANIFEST.json"));
  assert.ok(names.some((name) => name.startsWith("bridge-seed.json")));
  assert.ok(names.some((name) => name.startsWith("voice-bridge__wireweave-storage.json")));
  assert.ok(!names.some((name) => /diag|pre-compact|\.env/.test(name)));
  for (const name of names) assert.equal(statSync(join(result.dir, name)).mode & 0o777, 0o600);
  assert.equal(statSync(result.dir).mode & 0o777, 0o700);
  assert.ok(!readFileSync(join(result.dir, "MANIFEST.json"), "utf8").includes("must-never"));
});

test("verify restores into a scratch ledger, compares the seed with the live one and restore refuses a non-empty target", () => {
  const dir = state();
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  const made = createBackup(dir, out);
  const verified = verifyBackup(made.dir, { liveStateDir: dir });
  assert.equal(verified.ledgerRecords, 2);
  assert.equal(verified.seedMatchesLive, true);
  writeFileSync(join(dir, "bridge-seed.json"), JSON.stringify({ seedHex: "cd".repeat(32) }));
  assert.equal(verifyBackup(made.dir, { liveStateDir: dir }).seedMatchesLive, false);
  const target = join(mkdtempSync(join(tmpdir(), "zdb-restore-")), "data");
  assert.equal(restoreBackup(made.dir, target), 4);
  assert.equal(JSON.parse(readFileSync(join(target, "bridge-seed.json"), "utf8")).seedHex, "ab".repeat(32));
  assert.equal(new Ledger(join(target, "bridge-ledger.jsonl")).getState().checkpoints.get("discord"), 2);
  assert.throws(() => restoreBackup(made.dir, target), /new or empty directory/);
  assert.ok(existsSync(join(target, "voice-bridge", "wireweave-storage.json")));
});

test("a flipped byte or a missing seed fails loudly", () => {
  const dir = state();
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  const made = createBackup(dir, out);
  const stored = join(made.dir, readdirSync(made.dir).find((name) => name.startsWith("forum-map")) ?? "");
  const bytes = readFileSync(stored);
  bytes[bytes.length - 12] ^= 0xff;
  writeFileSync(stored, bytes);
  assert.throws(() => readBackup(made.dir));
  const empty = mkdtempSync(join(tmpdir(), "zdb-state-"));
  writeFileSync(join(empty, "forum-map.json"), "{}");
  assert.throws(() => createBackup(empty, out), /bridge-seed\.json is missing/);
});

test("an encrypted backup needs the passphrase, a wrong one fails and the seed is not readable in the files", () => {
  const dir = state();
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  const made = createBackup(dir, out, { passphrase: "correct horse battery staple" });
  assert.equal(made.encrypted, true);
  assert.throws(() => readBackup(made.dir), /encrypted/);
  assert.throws(() => readBackup(made.dir, "wrong passphrase"));
  assert.equal(verifyBackup(made.dir, { passphrase: "correct horse battery staple" }).files, 4);
  const seedFile = readdirSync(made.dir).find((name) => name.startsWith("bridge-seed.json")) ?? "";
  assert.ok(seedFile.endsWith(".gz.enc"));
  assert.ok(!readFileSync(join(made.dir, seedFile)).includes(Buffer.from("abababab")));
});

test("pruning keeps the newest N backups and never the partial directory", () => {
  const dir = state();
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  for (let day = 1; day <= 4; day += 1) createBackup(dir, out, { keep: 2, now: new Date("2026-11-0" + String(day) + "T10:00:00Z") });
  assert.deepEqual(backupNames(out), ["20261104T100000Z", "20261103T100000Z"]);
  assert.ok(!readdirSync(out).some((name) => name.endsWith(".partial")));
});

test("a backup cycle restores into scratch, compares the seed, records last-run.json and keeps 14 by default", () => {
  const dir = state();
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  for (let day = 10; day <= 26; day += 1) createBackup(dir, out, { keep: 99, now: new Date("2026-11-" + String(day) + "T10:00:00Z") });
  const now = new Date("2026-11-29T04:15:00Z");
  const cycle = runBackupCycle(dir, out, { now });
  assert.equal(cycle.ok, true);
  assert.equal(cycle.seedIdentical, true);
  assert.equal(cycle.restoredFiles, cycle.files);
  assert.equal(cycle.kept, 14);
  assert.equal(cycle.pruned.length, 4);
  assert.equal(backupStatus(out, now.getTime() + 3600 * 1000).ageSeconds, 3600);
  assert.equal(backupStatus(out, now.getTime()).ok, true);
  assert.equal(statSync(join(out, "last-run.json")).mode & 0o777, 0o600);
});

test("a failed cycle records the failure and rethrows; no status file means age -1", () => {
  const out = mkdtempSync(join(tmpdir(), "zdb-backups-"));
  assert.equal(backupStatus(out).ageSeconds, -1);
  const empty = mkdtempSync(join(tmpdir(), "zdb-state-"));
  assert.throws(() => runBackupCycle(empty, out, { now: new Date("2026-11-29T04:15:00Z") }), /bridge-seed\.json is missing/);
  const status = backupStatus(out, Date.parse("2026-11-29T05:15:00Z"));
  assert.equal(status.ok, false);
  assert.equal(status.ageSeconds, 3600);
  assert.equal(JSON.parse(readFileSync(join(out, "last-run.json"), "utf8")).ok, false);
});
