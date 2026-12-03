import { finalizeEvent, type Event } from "nostr-tools/pure";
import { OPUS_MAX_KBPS, OPUS_MIN_KBPS } from "./limits.js";
import type { ModerationView } from "./moderation-gate.js";
import { moderationLimits } from "./moderation-limits.js";

export const ROOM_LIMITS_PREFIX = "zellous-voice-bridge-limits:";
export const ROOM_LIMITS_KIND = 30078;
export const ROOM_LIMITS_REFRESH_MS = 600000;

type Section = Record<string, unknown>;

export function roomLimits(limits: Record<string, unknown>, discordChannelId: string, moderation: Pick<ModerationView, "aimedAtGuests"> | null = null): Section {
  const discord = limits.discord as Section;
  const zellous = limits.zellousRoom as Section;
  const audio = zellous.audio as Section | null;
  const camera = zellous.camera as Section;
  const bridgeIsHub = zellous.hub === "bridge" || zellous.hub === "idle";
  return {
    v: 1,
    moderation: moderationLimits(bridgeIsHub, moderation),
    opus: { minKbps: OPUS_MIN_KBPS, maxKbps: OPUS_MAX_KBPS },
    discord: {
      guildMaxKbps: discord.guildMaxBitrateKbps,
      channelKbps: (discord.channelBitrateKbps as Record<string, number>)[discordChannelId] ?? null,
      sentKbps: discord.sentToDiscordKbps,
      stereo: discord.sentToDiscordStereo,
      packetMs: discord.packetMs,
      camera: false,
      screenPicture: false,
      screenSound: discord.screenShareAudio
    },
    hub: {
      bridgeIsHub,
      audioMaxKbps: audio?.maxBitrateKbps ?? null,
      audioForwarding: audio?.forwarding ?? null,
      audioCeilingSource: audio?.source ?? null,
      videoForwarding: camera.forwarding,
      videoReencoded: camera.reencoded,
      videoCodecs: camera.codecs,
      videoCapKbps: camera.hubBitrateCapKbps,
      viewerLowData: camera.viewerLowData,
      viewerFull: camera.viewerFull
    }
  };
}

export interface BridgedRoom {
  type?: string;
  name?: string | null;
  discordId?: string | number | null;
}

export function bridgedVoiceRooms(rooms: BridgedRoom[]): Array<{ name: string; discordId: string }> {
  const byName = new Map<string, string>();
  for (const room of rooms) {
    if ((room.type !== "voice" && room.type !== "stage") || !room.name) continue;
    const id = String(room.discordId ?? "");
    if (/^[0-9]{17,20}$/.test(id)) byName.set(String(room.name), id);
  }
  return [...byName].map(([name, discordId]) => ({ name, discordId }));
}

export interface RoomLimitsPool {
  publish(event: Event): unknown;
}

export class RoomLimitsPublisher {
  private readonly sent = new Map<string, { body: string; at: number; created: number }>();
  published = 0;
  failures = 0;

  constructor(private readonly pool: RoomLimitsPool, private secretKey: Uint8Array | null, private readonly serverId: string, private readonly failed: (message: string) => void, private readonly now: () => number = Date.now) {}

  resign(secretKey: Uint8Array | null): void {
    this.secretKey = secretKey;
    for (const sent of this.sent.values()) sent.body = "";
  }

  offer(roomId: string, limits: Section): boolean {
    if (!this.secretKey) return false;
    const body = JSON.stringify(limits);
    const last = this.sent.get(roomId);
    const now = this.now();
    if (last && last.body === body && now - last.at < ROOM_LIMITS_REFRESH_MS) return false;
    const created = Math.max(Math.floor(now / 1000), (last?.created ?? 0) + 1);
    this.sent.set(roomId, { body, at: now, created });
    const event = finalizeEvent({ kind: ROOM_LIMITS_KIND, created_at: created, tags: [["d", ROOM_LIMITS_PREFIX + roomId], ["s", this.serverId]], content: JSON.stringify({ ...limits, ts: now }) }, this.secretKey);
    const fail = (error: unknown): void => {
      this.failures += 1;
      this.sent.delete(roomId);
      this.failed(error instanceof Error ? error.message : String(error));
    };
    try { void Promise.resolve(this.pool.publish(event)).catch(fail); } catch (error) { fail(error); }
    this.published += 1;
    return true;
  }
}
