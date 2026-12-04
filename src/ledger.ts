import { chmodSync, closeSync, readSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { createCanonicalEvent, makeIdempotencyKey, recordFromEvent } from "./canonical.js";
import { scrubPayload } from "./ledger-scrub.js";
import type { CanonicalEvent, LedgerRecord, LedgerState, MessageRecord, PresenceRecord, ProfileRecord, RoomRecord, Source, VoiceRecord, VoiceWorkerRecord, Operation } from "./types.js";

const nl = String.fromCharCode(10);
const LOAD_CHUNK_BYTES = 1024 * 1024;

export function rewriteWithoutText(path: string): number {
  const temp = path + ".scrub";
  const input = openSync(path, "r");
  const output = openSync(temp, "w", 0o600);
  const chunk = Buffer.alloc(LOAD_CHUNK_BYTES);
  let carry: Buffer = Buffer.alloc(0);
  let changed = 0;
  const handle = (raw: Buffer): void => {
    const line = raw.toString("utf8");
    if (!line.trim()) return;
    const record = JSON.parse(line) as LedgerRecord;
    const scrubbed = scrubPayload(record.payload);
    if (scrubbed.changed) changed += 1;
    writeSync(output, (scrubbed.changed ? JSON.stringify({ ...record, payload: scrubbed.payload }) : line) + nl);
  };
  try {
    for (;;) {
      const read = readSync(input, chunk, 0, chunk.length, null);
      if (read === 0) break;
      let data = Buffer.concat([carry, chunk.subarray(0, read)]);
      let start = 0;
      for (let index = data.indexOf(10, start); index >= 0; index = data.indexOf(10, start)) {
        handle(data.subarray(start, index));
        start = index + 1;
      }
      carry = Buffer.from(data.subarray(start));
    }
    if (carry.length > 0) handle(carry);
    fsyncSync(output);
  } finally {
    closeSync(input);
    closeSync(output);
  }
  renameSync(temp, path);
  return changed;
}

export interface AppendResult {
  duplicate: boolean;
  eventId: string;
}

function emptyState(): LedgerState {
  return {
    seen: new Map(),
    rooms: new Map(),
    roomsByDiscordId: new Map(),
    roomsByZellousId: new Map(),
    messages: new Map(),
    messagesByDiscordId: new Map(),
    messagesByZellousId: new Map(),
    presence: new Map(),
    profiles: new Map(),
    voice: new Map(),
    voiceWorkers: new Map(),
    suppressions: new Map(),
    identities: new Map(),
    checkpoints: new Map()
  };
}

function bridgeActor(source: Source) {
  return { source, sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null };
}

export function ownsState(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ZDBRIDGE_PROBE !== "1";
}

export class Ledger {
  private readonly stateValue: LedgerState;

  unscrubbed = 0;
  rewritten = 0;
  private readonly repair: boolean;

  constructor(private readonly path: string, options: { rewrite?: boolean; repair?: boolean } = {}) {
    this.repair = options.repair !== false;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.stateValue = emptyState();
    if (existsSync(this.path)) chmodSync(this.path, 0o600);
    this.load();
    if (options.rewrite && this.unscrubbed > 0) this.rewritten = rewriteWithoutText(this.path);
  }

  getState(): LedgerState {
    return this.stateValue;
  }

  load(): void {
    if (!existsSync(this.path)) return;
    const fd = openSync(this.path, "r");
    const chunk = Buffer.alloc(LOAD_CHUNK_BYTES);
    let carry: Buffer = Buffer.alloc(0);
    let goodBytes = 0;
    let lineNumber = 0;
    let torn: { line: string } | null = null;
    const handle = (raw: Buffer, terminated: boolean): void => {
      lineNumber += 1;
      const line = raw.toString("utf8");
      const lineBytes = raw.length + (terminated ? 1 : 0);
      if (!line.trim()) { if (!torn) goodBytes += lineBytes; return; }
      if (torn) throw new Error("ledger line " + String(lineNumber - 1) + " is corrupt and is not the last line");
      try {
        const record = JSON.parse(line) as LedgerRecord;
        const scrubbed = scrubPayload(record.payload);
        if (scrubbed.changed) this.unscrubbed += 1;
        this.applyRecord(scrubbed.changed ? { ...record, payload: scrubbed.payload } : record);
        goodBytes += lineBytes;
      } catch (error) {
        if (error instanceof SyntaxError) torn = { line };
        else throw error;
      }
    };
    try {
      for (;;) {
        const read = readSync(fd, chunk, 0, chunk.length, null);
        if (read === 0) break;
        let data = Buffer.concat([carry, chunk.subarray(0, read)]);
        let start = 0;
        for (let index = data.indexOf(10, start); index >= 0; index = data.indexOf(10, start)) {
          handle(data.subarray(start, index), true);
          start = index + 1;
        }
        data = data.subarray(start);
        carry = Buffer.from(data);
      }
      if (carry.length > 0) handle(carry, false);
    } finally {
      closeSync(fd);
    }
    if (torn && this.repair) {
      writeFileSync(this.path + ".torn", (torn as { line: string }).line + nl, { mode: 0o600 });
      truncateSync(this.path, goodBytes);
    }
  }

  append(record: LedgerRecord): AppendResult {
    if (this.stateValue.seen.has(record.idempotencyKey)) return { duplicate: true, eventId: this.stateValue.seen.get(record.idempotencyKey) ?? record.eventId };
    const stored = { ...record, payload: scrubPayload(record.payload).payload };
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, JSON.stringify(stored) + nl);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.applyRecord(stored);
    return { duplicate: false, eventId: record.eventId };
  }

  appendEvent(event: CanonicalEvent, kind = "canonical"): AppendResult {
    return this.append(recordFromEvent(event, kind));
  }

  hasIdempotencyKey(key: string): boolean {
    return this.stateValue.seen.has(key);
  }

  isSuppressed(eventId: string): boolean {
    return this.stateValue.suppressions.has(eventId);
  }

  basicEvent(source: Source, sourceId: string, operation: Operation, version: number, payload: Record<string, unknown>): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source,
      sourceId,
      operation,
      version,
      occurredAt: Date.now(),
      actor: bridgeActor(source),
      room: null,
      payload,
      suppressionKey: null,
      tracing: []
    });
  }

  createSuppression(eventId: string, targetSource: Source, targetId: string): AppendResult {
    const event = this.basicEvent("bridge", eventId, "suppression", 1, { eventId, targetSource, targetId });
    return this.appendEvent(event, "suppression");
  }

  createCheckpoint(source: Source, version: number): AppendResult {
    const event = this.basicEvent(source, source + ":" + String(version), "checkpoint", version, { source, version });
    return this.appendEvent(event, "checkpoint");
  }

  createIdentity(identityKey: string, pubkey: string): AppendResult {
    const legacy = makeIdempotencyKey("bridge", identityKey, "suppression", 1);
    if (this.stateValue.seen.has(legacy)) return { duplicate: true, eventId: this.stateValue.seen.get(legacy) ?? identityKey };
    const event = this.basicEvent("bridge", identityKey, "identity", 1, { identityKey, pubkey });
    return this.appendEvent(event, "identity");
  }

  private applyRecord(record: LedgerRecord): void {
    this.stateValue.seen.set(record.idempotencyKey, record.eventId);
    const room = record.payload.room as RoomRecord | undefined;
    if (room) {
      this.stateValue.rooms.set(room.roomId, room);
      if (room.discordId) this.stateValue.roomsByDiscordId.set(room.discordId, room.roomId);
      if (room.zellousId) this.stateValue.roomsByZellousId.set(room.zellousId, room.roomId);
    }
    const message = record.payload.message as MessageRecord | undefined;
    if (message) {
      this.stateValue.messages.set(message.messageId, message);
      if (message.discordId) this.stateValue.messagesByDiscordId.set(message.discordId, message.messageId);
      if (message.zellousEventId) this.stateValue.messagesByZellousId.set(message.zellousEventId, message.messageId);
    }
    const presence = record.payload.presence as PresenceRecord | undefined;
    if (presence) this.stateValue.presence.set(presence.userId, presence);
    const profile = record.payload.profile as ProfileRecord | undefined;
    if (profile) this.stateValue.profiles.set(profile.userId, profile);
    const voice = record.payload.voice as VoiceRecord | undefined;
    if (voice) this.stateValue.voice.set(voice.voiceId, voice);
    const worker = record.payload.worker as VoiceWorkerRecord | undefined;
    if (worker) this.stateValue.voiceWorkers.set(worker.workerId, worker);
    if (record.kind === "suppression") this.stateValue.suppressions.set(record.eventId, record.payload);
    const identityKey = record.payload.identityKey as string | undefined;
    const pubkey = record.payload.pubkey as string | undefined;
    if (identityKey && pubkey) this.stateValue.identities.set(identityKey, pubkey);
    const source = record.payload.source as string | undefined;
    const version = record.payload.version as number | undefined;
    if (source && typeof version === "number") this.stateValue.checkpoints.set(source, version);
  }
}