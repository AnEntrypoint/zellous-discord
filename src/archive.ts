import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { decrypt, encrypt, listFiles } from "./backup.js";

export const ARCHIVE_DIR = "/config/workspace/backups/zellous-discord";
export const ARCHIVE_KEEP = 7;
export const PASSPHRASE_FILE = "/config/workspace/backups/.zdb-archive-passphrase";
export const PASSPHRASE_MIN = 12;
const NAME = /^zdb-\d{8}T\d{6}Z\.zdba$/;

export function archivePassphrase(fromEnvironment: string | undefined, file: string = PASSPHRASE_FILE): string {
  if (fromEnvironment) return checked(fromEnvironment);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, randomBytes(24).toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
  }
  return checked(readFileSync(file, "utf8").trim());
}

export function archiveAndProve(stateDir: string, envFile: string, directory: string, passphrase: string): { file: string; files: number; pruned: string[]; restored: number } {
  const made = makeArchive(stateDir, envFile, directory, passphrase);
  const scratch = mkdtempSync(join(tmpdir(), "zdb-archive-restore-"));
  try {
    const restored = restoreArchive(made.file, join(scratch, "back"), passphrase);
    for (const [back, live] of [["data/bridge-seed.json", join(stateDir, "bridge-seed.json")], [".env", envFile]]) if (!readFileSync(join(scratch, "back", back)).equals(readFileSync(live))) throw new Error(back + " differs after restoring the new archive");
    return { ...made, restored };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

interface Stored { path: string; sha256: string; data: string }

const sha = (data: Buffer): string => createHash("sha256").update(data).digest("hex");

function checked(passphrase: string | undefined): string {
  if (!passphrase || passphrase.length < PASSPHRASE_MIN) throw new Error("the archive passphrase needs at least " + String(PASSPHRASE_MIN) + " characters (BACKUP_PASSPHRASE or " + PASSPHRASE_FILE + ")");
  return passphrase;
}

export function archiveNames(directory: string): string[] {
  return existsSync(directory) ? readdirSync(directory).filter((name) => NAME.test(name)).sort().reverse() : [];
}

export function makeArchive(stateDir: string, envFile: string, directory: string, passphrase: string | undefined, options: { keep?: number; now?: Date } = {}): { file: string; files: number; pruned: string[] } {
  const key = checked(passphrase);
  const sources = [...listFiles(stateDir).map((path) => ({ path: "data/" + path, from: join(stateDir, path) })), { path: ".env", from: envFile }];
  if (!sources.some((source) => source.path === "data/bridge-seed.json")) throw new Error("bridge-seed.json is missing; refusing to write an archive that cannot rebuild the bridge");
  const files: Stored[] = sources.map((source) => {
    const data = readFileSync(source.from);
    return { path: source.path, sha256: sha(data), data: data.toString("base64") };
  });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const name = "zdb-" + (options.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "") + ".zdba";
  const file = join(directory, name);
  writeFileSync(file + ".partial", encrypt(gzipSync(Buffer.from(JSON.stringify({ version: 1, files }))), key), { mode: 0o600 });
  renameSync(file + ".partial", file);
  const days = new Set<string>();
  const pruned = archiveNames(directory).filter((found) => {
    const day = found.slice(4, 12);
    if (days.has(day)) return true;
    days.add(day);
    return days.size > Math.max(1, options.keep ?? ARCHIVE_KEEP);
  });
  for (const old of pruned) rmSync(join(directory, old));
  return { file, files: files.length, pruned };
}

export function restoreArchive(file: string, target: string, passphrase: string | undefined): number {
  const key = checked(passphrase);
  const bundle = JSON.parse(gunzipSync(decrypt(readFileSync(file), key)).toString("utf8")) as { version: number; files: Stored[] };
  if (bundle.version !== 1) throw new Error("unknown archive version");
  if (existsSync(target) && readdirSync(target).length > 0) throw new Error("the restore target is not empty: " + target);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  chmodSync(target, 0o700);
  const root = resolve(target) + sep;
  for (const entry of bundle.files) {
    const to = resolve(target, entry.path);
    const data = Buffer.from(entry.data, "base64");
    if (!to.startsWith(root)) throw new Error("archive entry leaves the target directory");
    if (sha(data) !== entry.sha256) throw new Error("archive entry " + entry.path + " does not match its checksum");
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, data, { mode: 0o600 });
  }
  return bundle.files.length;
}
