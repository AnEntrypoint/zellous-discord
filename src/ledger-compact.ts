import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { LedgerRecord } from "./types.js";

export interface CompactionResult {
  records: number;
  stubbed: number;
  bytesBefore: number;
  bytesAfter: number;
  backup: string;
}

interface EntityPayload {
  room?: { roomId?: unknown };
  message?: { messageId?: unknown };
  presence?: { userId?: unknown };
  profile?: { userId?: unknown };
  voice?: { voiceId?: unknown };
  worker?: { workerId?: unknown };
  identityKey?: unknown;
  pubkey?: unknown;
  source?: unknown;
  version?: unknown;
}

function entityKeys(record: LedgerRecord): string[] {
  const payload = record.payload as EntityPayload;
  const keys: string[] = [];
  if (payload.room) keys.push("room:" + String(payload.room.roomId));
  if (payload.message) keys.push("message:" + String(payload.message.messageId));
  if (payload.presence) keys.push("presence:" + String(payload.presence.userId));
  if (payload.profile) keys.push("profile:" + String(payload.profile.userId));
  if (payload.voice) keys.push("voice:" + String(payload.voice.voiceId));
  if (payload.worker) keys.push("worker:" + String(payload.worker.workerId));
  if (record.kind === "suppression") keys.push("suppression:" + record.eventId);
  if (payload.identityKey && payload.pubkey) keys.push("identity:" + String(payload.identityKey));
  if (payload.source && typeof payload.version === "number") keys.push("checkpoint:" + String(payload.source));
  return keys;
}

export function compactLedgerText(text: string): { text: string; records: number; stubbed: number } {
  const lines = text.split("\n").filter((line) => line.trim());
  const records = lines.map((line) => JSON.parse(line) as LedgerRecord);
  const last = new Map<string, number>();
  records.forEach((record, index) => { for (const key of entityKeys(record)) last.set(key, index); });
  let stubbed = 0;
  const out = records.map((record, index) => {
    const keys = entityKeys(record);
    if (keys.some((key) => last.get(key) === index)) return JSON.stringify(record);
    if (Object.keys(record.payload).length === 0) return JSON.stringify(record);
    stubbed += 1;
    return JSON.stringify({ ...record, payload: {} });
  });
  return { text: out.join("\n") + "\n", records: records.length, stubbed };
}

export function compactLedgerFile(path: string): CompactionResult {
  if (!existsSync(path)) throw new Error("ledger not found");
  const original = readFileSync(path, "utf8");
  const compacted = compactLedgerText(original);
  const backup = path + ".pre-compact";
  copyFileSync(path, backup);
  chmodSync(backup, 0o600);
  const temp = path + ".compact";
  writeFileSync(temp, compacted.text, { mode: 0o600 });
  renameSync(temp, path);
  return { records: compacted.records, stubbed: compacted.stubbed, bytesBefore: Buffer.byteLength(original), bytesAfter: Buffer.byteLength(compacted.text), backup };
}
