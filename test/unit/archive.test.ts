import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { archiveNames, makeArchive, restoreArchive } from "../../src/archive.js";
import { tempDir } from "../tmp.js";

test("the archive restores the state and configuration, keeps a rolling few and needs the passphrase", () => {
  const state = tempDir("zdb-archive-state-");
  const out = tempDir("zdb-archive-out-");
  const env = join(state, "env");
  writeFileSync(join(state, "bridge-seed.json"), "{\"seed\":\"s\"}");
  writeFileSync(env, "DISCORD_TOKEN=placeholder\n");
  assert.throws(() => makeArchive(state, env, out, "short"), /BACKUP_PASSPHRASE/);
  const passphrase = "a long enough phrase";
  for (let day = 1; day <= 3; day += 1) makeArchive(state, env, out, passphrase, { keep: 2, now: new Date(Date.UTC(2026, 0, day)) });
  assert.deepEqual(archiveNames(out), ["zdb-20260103T000000Z.zdba", "zdb-20260102T000000Z.zdba"]);
  const target = join(tempDir("zdb-archive-back-"), "restored");
  assert.throws(() => restoreArchive(join(out, archiveNames(out)[0]), target, "another long phrase"));
  assert.equal(restoreArchive(join(out, archiveNames(out)[0]), target, passphrase), 2);
  assert.equal(readFileSync(join(target, ".env"), "utf8"), "DISCORD_TOKEN=placeholder\n");
  assert.throws(() => restoreArchive(join(out, archiveNames(out)[0]), target, passphrase), /not empty/);
});
