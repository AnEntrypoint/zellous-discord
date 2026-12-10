import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { archiveAndProve, archiveNames, archivePassphrase, makeArchive, restoreArchive } from "../../src/archive.js";
import { tempDir } from "../tmp.js";

test("the archive restores the state and configuration, keeps a rolling few and needs the passphrase", () => {
  const state = tempDir("zdb-archive-state-");
  const out = tempDir("zdb-archive-out-");
  const env = join(state, "env");
  writeFileSync(join(state, "bridge-seed.json"), "{\"seed\":\"s\"}");
  writeFileSync(env, "DISCORD_TOKEN=placeholder\n");
  assert.throws(() => makeArchive(state, env, out, "short"), /passphrase/);
  const passphrase = "a long enough phrase";
  for (let day = 1; day <= 3; day += 1) makeArchive(state, env, out, passphrase, { keep: 2, now: new Date(Date.UTC(2026, 0, day)) });
  makeArchive(state, env, out, passphrase, { keep: 2, now: new Date(Date.UTC(2026, 0, 3, 12)) });
  assert.deepEqual(archiveNames(out), ["zdb-20260103T120000Z.zdba", "zdb-20260102T000000Z.zdba"]);
  const target = join(tempDir("zdb-archive-back-"), "restored");
  assert.throws(() => restoreArchive(join(out, archiveNames(out)[0]), target, "another long phrase"));
  assert.equal(restoreArchive(join(out, archiveNames(out)[0]), target, passphrase), 2);
  assert.equal(readFileSync(join(target, ".env"), "utf8"), "DISCORD_TOKEN=placeholder\n");
  assert.throws(() => restoreArchive(join(out, archiveNames(out)[0]), target, passphrase), /not empty/);
});

test("a passphrase is generated once into a private file and a new archive proves it restores", () => {
  const state = tempDir("zdb-archive-state-");
  const file = join(tempDir("zdb-archive-phrase-"), "phrase");
  writeFileSync(join(state, "bridge-seed.json"), "{}");
  writeFileSync(join(state, "env"), "A=1\n");
  const first = archivePassphrase(undefined, file);
  assert.equal(archivePassphrase(undefined, file), first);
  assert.ok(first.length >= 24);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(archiveAndProve(state, join(state, "env"), tempDir("zdb-archive-out-"), first).restored, 2);
});
