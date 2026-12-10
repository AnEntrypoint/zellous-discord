import { loadConfigFromEnvFile } from "./config.js";
import { ownerHex, requireOwnerKey, resolveServerId } from "./identity.js";
import { liveInventory } from "./live/inventory.js";
import { publishOwnerBundle } from "./live/discover.js";
import { publishRoomSnapshot, rollbackRoomSnapshot } from "./live/reconcile.js";
import { publishChatEvent } from "./live/chat.js";
import { voiceSmoke } from "./live/voice.js";
import { cleanupDuplicateChannels, rollbackCleanup } from "./live/cleanup.js";
import { BridgeService } from "./service.js";
import { compactLedgerFile } from "./ledger-compact.js";
import { ARCHIVE_DIR, archiveAndProve, archiveNames, archivePassphrase, restoreArchive } from "./archive.js";
import { createBackup, resolveBackup, restoreBackup, runBackupCycle, verifyBackup } from "./backup.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

function resolvedIdentity() {
  const config = loadConfigFromEnvFile();
  const owner = ownerHex(config);
  return { config, owner, serverId: resolveServerId(config, owner) };
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? "serve";
  if (command === "serve") {
    const service = new BridgeService();
    await service.start();
    return;
  }
  if (command === "health") {
    const { config } = resolvedIdentity();
    const response = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health", { signal: AbortSignal.timeout(10000) });
    console.log(JSON.stringify(await response.json()));
    return;
  }
  if (command === "reconcile" || command === "snapshot-reconcile") {
    const { config, serverId } = resolvedIdentity();
    const result = await publishRoomSnapshot(config, serverId);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "archive-make" || command === "archive-restore") {
    const config = loadConfigFromEnvFile();
    const directory = process.env.ARCHIVE_DIR ?? ARCHIVE_DIR;
    if (command === "archive-make") console.log(JSON.stringify(archiveAndProve(config.bridgeStateDir, ".env", directory, archivePassphrase(process.env.BACKUP_PASSPHRASE))));
    else {
      const [which, target] = [process.argv[3], process.argv[4]];
      if (!which || !target) throw new Error("usage: archive-restore <file|latest> <new directory>");
      const file = which === "latest" ? join(directory, archiveNames(directory)[0] ?? "none") : which;
      console.log(JSON.stringify({ restored: restoreArchive(file, target, archivePassphrase(process.env.BACKUP_PASSPHRASE)), target }));
    }
    return;
  }
  if (command === "backup" || command === "backup-run" || command === "backup-verify" || command === "backup-restore" || command === "backup-check") {
    const { config } = resolvedIdentity();
    const backupDir = process.env.BACKUP_DIR ?? join(dirname(config.bridgeStateDir), "backups");
    const passphrase = process.env.BACKUP_PASSPHRASE || undefined;
    if (command === "backup") console.log(JSON.stringify(createBackup(config.bridgeStateDir, backupDir, { passphrase, keep: Number(process.env.BACKUP_KEEP ?? 14) })));
    else if (command === "backup-run") {
      console.log(JSON.stringify(runBackupCycle(config.bridgeStateDir, backupDir, { passphrase, keep: Number(process.env.BACKUP_KEEP ?? 14) })));
      const made = archiveAndProve(config.bridgeStateDir, ".env", process.env.ARCHIVE_DIR ?? ARCHIVE_DIR, archivePassphrase(passphrase));
      console.log(JSON.stringify({ archive: made.file, files: made.files, restored: made.restored, pruned: made.pruned.length }));
    }
    else if (command === "backup-verify") console.log(JSON.stringify(verifyBackup(resolveBackup(backupDir, process.argv[3] ?? "latest"), { passphrase, liveStateDir: config.bridgeStateDir })));
    else if (command === "backup-restore") {
      const target = process.argv[4];
      if (!target) throw new Error("usage: backup-restore <backup name|latest> <new directory>");
      console.log(JSON.stringify({ restored: restoreBackup(resolveBackup(backupDir, process.argv[3] ?? "latest"), target, passphrase), target }));
    } else {
      const scratch = mkdtempSync(join(tmpdir(), "zdb-backup-check-"));
      try {
        const made = createBackup(config.bridgeStateDir, scratch, { passphrase, keep: 1 });
        console.log(JSON.stringify({ made: { files: made.files, bytes: made.bytes, encrypted: made.encrypted }, verified: verifyBackup(made.dir, { passphrase, liveStateDir: config.bridgeStateDir }) }));
      } finally { rmSync(scratch, { recursive: true, force: true }); }
    }
    return;
  }
  if (command === "alerts") {
    const { config } = resolvedIdentity();
    const response = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health", { signal: AbortSignal.timeout(10000) });
    const health = await response.json() as { status?: string; alerts?: string[]; voiceActivity?: { state?: string; reason?: string } };
    const alerts = health.alerts ?? [];
    console.log(JSON.stringify({ status: health.status, alerts, voiceActivity: health.voiceActivity }));
    if (alerts.length > 0 || health.status === "degraded" || health.status === "stopping") process.exitCode = 1;
    return;
  }
  if (command === "ledger-compact") {
    const { config } = resolvedIdentity();
    const live = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health", { signal: AbortSignal.timeout(3000) }).then(() => true, () => false);
    if (live) throw new Error("the service is running; stop it before compacting the ledger");
    const result = compactLedgerFile(join(config.bridgeStateDir, "bridge-ledger.jsonl"));
    console.log(JSON.stringify(result));
    return;
  }
  if (command === "snapshot-rollback") {
    const { config } = resolvedIdentity();
    const result = await rollbackRoomSnapshot(config);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "cleanup") {
    const { config, serverId } = resolvedIdentity();
    const result = await cleanupDuplicateChannels(config, serverId);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "cleanup-rollback") {
    const { config } = resolvedIdentity();
    const result = await rollbackCleanup(config);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "discover-publish") {
    const { config, serverId } = resolvedIdentity();
    const result = await publishOwnerBundle(config, serverId);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "chat-post") {
    const { config, serverId } = resolvedIdentity();
    const channelId = process.argv[3] ?? "";
    const content = process.argv.slice(4).join(" ");
    const result = await publishChatEvent(config, serverId, channelId, content);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "inventory") {
    const { config, serverId } = resolvedIdentity();
    const result = await liveInventory(config, serverId);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (command === "voice-smoke") {
    const { config } = resolvedIdentity();
    const result = await voiceSmoke(config);
    console.log(JSON.stringify({ ...result, closed: true }));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  throw new Error("unknown command " + command);
}

await main();