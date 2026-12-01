import type { Event } from "nostr-tools/pure";
import { dTagOf, KIND_APP_DATA, MAX_FUTURE_SECONDS, RolesView, tagValue, verifiedSignature } from "../radio/schema.js";
import type { AudioSettings } from "./audio-settings.js";
import type { MetricSample } from "../observability.js";

export const QUALITY_PREFIX = "zellous-voice-quality:";
export const QUALITY_MIN_KBPS = 8;
export const QUALITY_MAX_KBPS = 510;

export interface QualityValue {
  bitrateKbps: number;
  stereo: boolean;
  fec: boolean;
}

export type QualityVerdict = { ok: true; roomId: string; signer: string; createdAt: number; policy: QualityValue | null } | { ok: false; reason: string };

export function parseQualityContent(content: string): { policy: QualityValue | null } | null {
  let data: Record<string, unknown>;
  try { data = JSON.parse(content) as Record<string, unknown>; } catch { return null; }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  if (data.clear === true) return { policy: null };
  const raw = Number(data.bitrateKbps);
  if (typeof data.bitrateKbps !== "number" || !Number.isFinite(raw)) return null;
  return { policy: { bitrateKbps: Math.min(QUALITY_MAX_KBPS, Math.max(QUALITY_MIN_KBPS, Math.round(raw))), stereo: data.stereo !== false, fec: data.fec !== false } };
}

export function checkQualityEvent(event: Event, serverId: string, rooms: Map<string, string>, roles: RolesView, nowSeconds: number): QualityVerdict {
  if (event.kind !== KIND_APP_DATA) return { ok: false, reason: "kind" };
  const d = dTagOf(event);
  if (!d || !d.startsWith(QUALITY_PREFIX)) return { ok: false, reason: "dtag" };
  const roomId = d.slice(QUALITY_PREFIX.length);
  if (!rooms.has(roomId)) return { ok: false, reason: "unknown-room" };
  const scope = tagValue(event, "s");
  if (scope !== null && scope !== serverId) return { ok: false, reason: "wrong-server" };
  if (event.created_at > nowSeconds + MAX_FUTURE_SECONDS) return { ok: false, reason: "future" };
  if (roles.rank(event.pubkey) < 3) return { ok: false, reason: "signer-not-admin" };
  if (!verifiedSignature(event)) return { ok: false, reason: "signature" };
  const parsed = parseQualityContent(event.content);
  if (!parsed) return { ok: false, reason: "content" };
  return { ok: true, roomId, signer: event.pubkey, createdAt: event.created_at, policy: parsed.policy };
}

export interface QualityPool {
  subscribe(id: string, filters: Array<Record<string, unknown>>, onEvent: (event: Event) => void): unknown;
  unsubscribe?(id: string): unknown;
}

export interface QualityLog {
  info(message: string, detail?: Record<string, unknown>): void;
}

interface Winner {
  roomId: string;
  signer: string;
  createdAt: number;
  policy: QualityValue | null;
}

export class QualityPolicy {
  private readonly events = new Map<string, Map<string, Event[]>>();
  private winners = new Map<string, Winner>();
  private subscribed = "";
  private timer: NodeJS.Timeout | null = null;
  private appliedKey = "";
  accepted = 0;
  rejected = new Map<string, number>();

  constructor(private readonly pool: QualityPool, private readonly serverId: string, private readonly rooms: () => Map<string, string>, private readonly roles: RolesView, private readonly currentRoom: () => string | null, private readonly audio: AudioSettings, private readonly log: QualityLog, private readonly clock: () => number = Date.now) {}

  start(): void {
    this.attach();
    this.timer = setInterval(() => { this.attach(); this.recompute(); }, 2000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.audio.setPolicy(null);
  }

  private attach(): void {
    const ids = [...this.rooms().keys()].sort();
    const key = ids.join(",");
    if (ids.length === 0 || key === this.subscribed) return;
    this.subscribed = key;
    this.pool.unsubscribe?.("zdb-quality-" + this.serverId);
    this.pool.subscribe("zdb-quality-" + this.serverId, [{ kinds: [KIND_APP_DATA], "#d": ids.map((id) => QUALITY_PREFIX + id) }], (event) => this.observe(event));
  }

  observe(event: Event): boolean {
    const d = dTagOf(event);
    if (event.kind !== KIND_APP_DATA || !d?.startsWith(QUALITY_PREFIX)) return false;
    const roomId = d.slice(QUALITY_PREFIX.length);
    if (!this.rooms().has(roomId)) return false;
    const bySigner = this.events.get(roomId) ?? new Map<string, Event[]>();
    const list = bySigner.get(event.pubkey) ?? [];
    if (list.some((item) => item.id === event.id)) return false;
    list.push(event);
    list.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
    bySigner.set(event.pubkey, list.slice(0, 8));
    this.events.set(roomId, bySigner);
    this.recompute();
    return true;
  }

  rolesChanged(): void {
    this.recompute();
  }

  recompute(): void {
    const next = new Map<string, Winner>();
    const rooms = this.rooms();
    const seen = new Map<string, string>();
    for (const [roomId, bySigner] of this.events) {
      for (const list of bySigner.values()) {
        for (const event of list) {
          const verdict = checkQualityEvent(event, this.serverId, rooms, this.roles, Math.floor(this.clock() / 1000));
          if (!verdict.ok) { seen.set(event.id, verdict.reason); continue; }
          const current = next.get(roomId);
          if (!current || verdict.createdAt > current.createdAt || (verdict.createdAt === current.createdAt && verdict.signer > current.signer)) next.set(roomId, { roomId, signer: verdict.signer, createdAt: verdict.createdAt, policy: verdict.policy });
          break;
        }
      }
    }
    this.winners = next;
    this.rejected = new Map<string, number>();
    for (const reason of seen.values()) this.rejected.set(reason, (this.rejected.get(reason) ?? 0) + 1);
    this.accepted = next.size;
    this.apply();
  }

  private apply(): void {
    const room = this.currentRoom();
    const winner = room ? this.winners.get(room) ?? null : null;
    const policy = winner?.policy ?? null;
    const key = room && winner && policy ? [room, winner.signer, winner.createdAt, policy.bitrateKbps, policy.stereo, policy.fec].join("|") : "";
    if (key === this.appliedKey) return;
    this.appliedKey = key;
    if (room && winner && policy) {
      this.audio.setPolicy({ roomId: room, bitrateKbps: policy.bitrateKbps, stereo: policy.stereo, fec: policy.fec, signer: winner.signer, createdAt: winner.createdAt });
      this.log.info("room quality policy applied", { room, bitrateKbps: policy.bitrateKbps, stereo: policy.stereo, fec: policy.fec, signer: winner.signer.slice(0, 8) });
    } else {
      this.audio.setPolicy(null);
      this.log.info("room quality policy cleared", { room: room ?? null });
    }
  }

  health(): Record<string, unknown> {
    const room = this.currentRoom();
    const winner = room ? this.winners.get(room) ?? null : null;
    return {
      room,
      policyActive: Boolean(winner?.policy),
      signer: winner?.policy ? winner.signer : null,
      createdAt: winner?.policy ? new Date(winner.createdAt * 1000).toISOString() : null,
      policy: winner?.policy ?? null,
      roomsWithPolicy: [...this.winners.values()].filter((entry) => entry.policy).length,
      rooms: this.winners.size,
      rejected: Object.fromEntries(this.rejected)
    };
  }

  samples(): MetricSample[] {
    const room = this.currentRoom();
    const winner = room ? this.winners.get(room) ?? null : null;
    const rejectedTotal = [...this.rejected.values()].reduce((a, b) => a + b, 0);
    return [
      { name: "audio.policy_active", value: winner?.policy ? 1 : 0, kind: "gauge" },
      { name: "audio.policy_bitrate_kbps", value: winner?.policy?.bitrateKbps ?? 0, kind: "gauge" },
      { name: "audio.policy_stereo", value: winner?.policy ? (winner.policy.stereo ? 1 : 0) : 0, kind: "gauge" },
      { name: "audio.policy_fec", value: winner?.policy ? (winner.policy.fec ? 1 : 0) : 0, kind: "gauge" },
      { name: "audio.policy_rooms_with_policy", value: [...this.winners.values()].filter((entry) => entry.policy).length, kind: "gauge" },
      { name: "audio.policy_events_rejected", value: rejectedTotal, kind: "gauge" }
    ];
  }
}
