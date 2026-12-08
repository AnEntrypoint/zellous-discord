import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeArchive, restoreArchive } from "../dist/archive.js";
import { loadConfigFromEnvFile } from "../dist/config.js";

const config = loadConfigFromEnvFile();
const scratch = mkdtempSync(join(tmpdir(), "zdb-archive-check-"));
try {
  const passphrase = randomBytes(24).toString("hex");
  const made = makeArchive(config.bridgeStateDir, ".env", join(scratch, "out"), passphrase);
  const sealed = readFileSync(made.file);
  assert.ok(!sealed.includes("DISCORD_TOKEN"), "the archive holds readable configuration");
  assert.throws(function() { restoreArchive(made.file, join(scratch, "wrong"), "x".repeat(20)); });
  const restored = restoreArchive(made.file, join(scratch, "back"), passphrase);
  assert.equal(restored, made.files);
  for (const [back, live] of [["data/bridge-seed.json", join(config.bridgeStateDir, "bridge-seed.json")], [".env", ".env"]]) assert.ok(readFileSync(join(scratch, "back", back)).equals(readFileSync(live)), back + " differs after restore");
  console.log("ARCHIVE_CHECK_PASS files=" + String(restored) + " bytes=" + String(sealed.length) + " seedIdentical=true configIdentical=true wrongPassphraseRefused=true; throwaway copy removed");
} finally { rmSync(scratch, { recursive: true, force: true }); }
