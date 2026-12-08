import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Ledger } from "./ledger.js";

export const BACKUP_FILES = [
  "bridge-seed.json",
  "bridge-ledger.jsonl",
  "bridge-echoes.json",
  "message-links.json",
  "identity-links.json",
  "removal-index.jsonl",
  "welcome.json",
  "zellous-names.json",
  "forum-map.json",
  "voice-bridge-key.json",
  "wireweave-storage.json",
  "voice-evidence.json",
  "voice-proof.json",
  "audio-settings.json",
  "discover-events.json",
  "restart-count.json",
  "relay-heal.json",
  "snapshot-backup.json",
  "cleanup-backup.json"
];
export const BACKUP_DIRS = ["voice-bridge"];
const MAGIC = Buffer.from("ZDBE1");
const NAME = /^\d{8}T\d{6}Z$/;

export interface BackupEntry {
  path: string;
  stored: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  encrypted: boolean;
  files: BackupEntry[];
}

export interface BackupResult {
  dir: string;
  files: number;
  bytes: number;
  encrypted: boolean;
  pruned: string[];
}

export interface VerifyResult {
  dir: string;
  files: number;
  encrypted: boolean;
  ledgerRecords: number;
  rooms: number;
  messages: number;
  seedMatchesLive: boolean | null;
}

function sha(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function encrypt(data: Buffer, passphrase: string): Buffer {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32), iv);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function decrypt(data: Buffer, passphrase: string): Buffer {
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("backup file is not encrypted with this format");
  const salt = data.subarray(5, 21);
  const iv = data.subarray(21, 33);
  const tag = data.subarray(33, 49);
  const decipher = createDecipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data.subarray(49)), decipher.final()]);
}

export function listFiles(stateDir: string): string[] {
  const found: string[] = [];
  for (const name of BACKUP_FILES) if (existsSync(join(stateDir, name))) found.push(name);
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!entry.name.endsWith(".tmp")) found.push(relative(stateDir, full));
    }
  };
  for (const name of BACKUP_DIRS) if (existsSync(join(stateDir, name))) walk(join(stateDir, name));
  return found;
}

export function backupNames(backupDir: string): string[] {
  if (!existsSync(backupDir)) return [];
  return readdirSync(backupDir).filter((name) => NAME.test(name)).sort().reverse();
}

export function createBackup(stateDir: string, backupDir: string, options: { passphrase?: string; keep?: number; now?: Date } = {}): BackupResult {
  const now = options.now ?? new Date();
  const name = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const final = join(backupDir, name);
  const partial = final + ".partial";
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { mode: 0o700 });
  const files: BackupEntry[] = [];
  let total = 0;
  for (const path of listFiles(stateDir)) {
    const data = readFileSync(join(stateDir, path));
    const packed = gzipSync(data);
    const stored = path.split("/").join("__") + ".gz" + (options.passphrase ? ".enc" : "");
    writeFileSync(join(partial, stored), options.passphrase ? encrypt(packed, options.passphrase) : packed, { mode: 0o600 });
    files.push({ path, stored, bytes: data.length, sha256: sha(data) });
    total += data.length;
  }
  if (!files.some((entry) => entry.path === "bridge-seed.json")) throw new Error("bridge-seed.json is missing from the state directory; refusing to write a backup that cannot restore the author identities");
  const manifest: BackupManifest = { version: 1, createdAt: now.toISOString(), encrypted: Boolean(options.passphrase), files };
  writeFileSync(join(partial, "MANIFEST.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  renameSync(partial, final);
  chmodSync(final, 0o700);
  const pruned: string[] = [];
  for (const old of backupNames(backupDir).slice(Math.max(1, options.keep ?? 14))) {
    rmSync(join(backupDir, old), { recursive: true, force: true });
    pruned.push(old);
  }
  return { dir: final, files: files.length, bytes: total, encrypted: manifest.encrypted, pruned };
}

export interface CycleResult {
  ok: boolean;
  at: string;
  backup: string;
  files: number;
  bytes: number;
  ledgerRecords: number;
  rooms: number;
  messages: number;
  restoredFiles: number;
  seedIdentical: boolean;
  kept: number;
  pruned: string[];
}

export interface BackupStatus {
  ageSeconds: number;
  ok: boolean;
  at: string | null;
}

const LAST_RUN = "last-run.json";

export function runBackupCycle(stateDir: string, backupDir: string, options: { passphrase?: string; keep?: number; now?: Date } = {}): CycleResult {
  const at = (options.now ?? new Date()).toISOString();
  try {
    const made = createBackup(stateDir, backupDir, { passphrase: options.passphrase, keep: options.keep ?? 14, now: options.now });
    const verified = verifyBackup(made.dir, { passphrase: options.passphrase, liveStateDir: stateDir });
    if (verified.seedMatchesLive !== true) throw new Error("the backup seed does not equal the live seed");
    const scratch = mkdtempSync(join(tmpdir(), "zdb-restore-check-"));
    let restoredFiles = 0;
    try {
      restoredFiles = restoreBackup(made.dir, join(scratch, "data"), options.passphrase);
      if (restoredFiles !== made.files) throw new Error("restore produced " + String(restoredFiles) + " files, expected " + String(made.files));
      if (sha(readFileSync(join(scratch, "data", "bridge-seed.json"))) !== sha(readFileSync(join(stateDir, "bridge-seed.json")))) throw new Error("the restored seed differs from the live seed");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const result: CycleResult = { ok: true, at, backup: made.dir.split("/").pop() ?? made.dir, files: made.files, bytes: made.bytes, ledgerRecords: verified.ledgerRecords, rooms: verified.rooms, messages: verified.messages, restoredFiles, seedIdentical: true, kept: backupNames(backupDir).length, pruned: made.pruned };
    writeFileSync(join(backupDir, LAST_RUN), JSON.stringify(result), { mode: 0o600 });
    return result;
  } catch (error) {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(backupDir, LAST_RUN), JSON.stringify({ ok: false, at, error: error instanceof Error ? error.message.slice(0, 300) : "unknown" }), { mode: 0o600 });
    throw error;
  }
}

export function backupStatus(backupDir: string, now: number = Date.now()): BackupStatus {
  const path = join(backupDir, LAST_RUN);
  if (!existsSync(path)) return { ageSeconds: -1, ok: false, at: null };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { ok?: unknown; at?: unknown };
    const at = typeof parsed.at === "string" ? Date.parse(parsed.at) : NaN;
    if (!Number.isFinite(at)) return { ageSeconds: -1, ok: false, at: null };
    return { ageSeconds: Math.max(0, Math.floor((now - at) / 1000)), ok: parsed.ok === true, at: new Date(at).toISOString() };
  } catch (error) {
    if (error instanceof SyntaxError) return { ageSeconds: -1, ok: false, at: null };
    throw error;
  }
}

export function resolveBackup(backupDir: string, which: string): string {
  if (which === "latest") {
    const newest = backupNames(backupDir)[0];
    if (!newest) throw new Error("no backup in " + backupDir);
    return join(backupDir, newest);
  }
  return existsSync(which) ? which : join(backupDir, which);
}

export function readBackup(dir: string, passphrase?: string): Map<string, Buffer> {
  const manifest = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8")) as BackupManifest;
  if (manifest.version !== 1) throw new Error("unknown backup manifest version");
  if (manifest.encrypted && !passphrase) throw new Error("this backup is encrypted: set BACKUP_PASSPHRASE");
  const out = new Map<string, Buffer>();
  for (const entry of manifest.files) {
    const stored = readFileSync(join(dir, entry.stored));
    const data = gunzipSync(manifest.encrypted ? decrypt(stored, passphrase ?? "") : stored);
    if (data.length !== entry.bytes || sha(data) !== entry.sha256) throw new Error("backup file " + entry.path + " does not match its checksum");
    out.set(entry.path, data);
  }
  return out;
}

export function writeReplacement(dir: string, target: string, changed: Map<string, Buffer>, passphrase?: string): void {
  const manifest = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8")) as BackupManifest;
  if (manifest.encrypted && !passphrase) throw new Error("this backup is encrypted: set BACKUP_PASSPHRASE");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { mode: 0o700 });
  const files = manifest.files.map((entry) => {
    const data = changed.get(entry.path);
    if (!data) {
      writeFileSync(join(target, entry.stored), readFileSync(join(dir, entry.stored)), { mode: 0o600 });
      return entry;
    }
    const packed = gzipSync(data);
    writeFileSync(join(target, entry.stored), manifest.encrypted ? encrypt(packed, passphrase ?? "") : packed, { mode: 0o600 });
    return { ...entry, bytes: data.length, sha256: sha(data) };
  });
  writeFileSync(join(target, "MANIFEST.json"), JSON.stringify({ ...manifest, files }, null, 2), { mode: 0o600 });
}

export function verifyBackup(dir: string, options: { passphrase?: string; liveStateDir?: string } = {}): VerifyResult {
  const files = readBackup(dir, options.passphrase);
  for (const [path, data] of files) if (path.endsWith(".json")) JSON.parse(data.toString("utf8"));
  const seed = files.get("bridge-seed.json");
  if (!seed) throw new Error("backup holds no bridge-seed.json");
  const scratch = mkdtempSync(join(tmpdir(), "zdb-verify-"));
  try {
    const ledgerBytes = files.get("bridge-ledger.jsonl");
    let records = 0;
    let rooms = 0;
    let messages = 0;
    if (ledgerBytes) {
      writeFileSync(join(scratch, "ledger.jsonl"), ledgerBytes, { mode: 0o600 });
      const state = new Ledger(join(scratch, "ledger.jsonl")).getState();
      records = state.seen.size;
      rooms = state.rooms.size;
      messages = state.messages.size;
    }
    let seedMatchesLive: boolean | null = null;
    if (options.liveStateDir && existsSync(join(options.liveStateDir, "bridge-seed.json"))) seedMatchesLive = sha(readFileSync(join(options.liveStateDir, "bridge-seed.json"))) === sha(seed);
    const manifest = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8")) as BackupManifest;
    return { dir, files: files.size, encrypted: manifest.encrypted, ledgerRecords: records, rooms, messages, seedMatchesLive };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function restoreBackup(dir: string, target: string, passphrase?: string): number {
  if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length > 0)) throw new Error("restore target must be a new or empty directory: " + target);
  const files = readBackup(dir, passphrase);
  mkdirSync(target, { recursive: true, mode: 0o700 });
  for (const [path, data] of files) {
    const out = join(target, path);
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
    writeFileSync(out, data, { mode: 0o600 });
  }
  return files.size;
}
