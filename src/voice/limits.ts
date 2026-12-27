export const OPUS_MIN_KBPS = 8;
export const OPUS_MAX_KBPS = 510;

export interface LimitsInput {
  discordTierBitrate: number | null;
  discordChannelBitrates: Record<string, number>;
  toDiscordBitrate: number | null;
  toZellousBitrate: number | null;
  stereoToDiscord: boolean;
  stereoToZellous: boolean;
  frameMs: number;
  room: string | null;
  policy: { bitrateKbps: number; stereo: boolean; fec: boolean } | null;
}

const kbps = (bits: number | null): number | null => (bits ? Math.round(bits / 1000) : null);

export function voiceLimits(input: LimitsInput): Record<string, unknown> {
  return {
    version: 2,
    opus: { minBitrateKbps: OPUS_MIN_KBPS, maxBitrateKbps: OPUS_MAX_KBPS },
    discord: {
      guildMaxBitrateKbps: kbps(input.discordTierBitrate),
      channelBitrateKbps: Object.fromEntries(Object.entries(input.discordChannelBitrates).map(([id, bits]) => [id, Math.round(bits / 100) / 10])),
      sentToDiscordKbps: kbps(input.toDiscordBitrate),
      sentToDiscordStereo: input.stereoToDiscord,
      sentToZellousKbps: kbps(input.toZellousBitrate),
      sentToZellousStereo: input.stereoToZellous,
      packetMs: input.frameMs,
      video: false,
      screenShare: false,
      screenShareAudio: "mixed-into-the-sender-voice"
    },
    zellousRoom: { room: input.room, topology: "direct-mesh", acceptsFromZellousMaxKbps: input.policy ? input.policy.bitrateKbps : OPUS_MAX_KBPS, policy: input.policy, video: "not-carried-by-the-bridge" }
  };
}
