export const OPUS_MIN_KBPS = 8;
export const OPUS_MAX_KBPS = 510;
export const HUB_VIDEO_CODECS = ["VP8"];

export function capAudioBandwidth(sdp: string, kbpsLimit: number): string {
  const out: string[] = [];
  let audio = false;
  for (const line of sdp.split("\r\n")) {
    if (line.startsWith("m=")) audio = line.startsWith("m=audio");
    if (audio && line.startsWith("b=")) continue;
    out.push(line);
    if (audio && line.startsWith("c=")) out.push("b=AS:" + String(kbpsLimit), "b=TIAS:" + String(kbpsLimit * 1000));
  }
  return out.join("\r\n");
}

export interface LimitsInput {
  discordTierBitrate: number | null;
  discordChannelBitrates: Record<string, number>;
  toDiscordBitrate: number | null;
  toZellousBitrate: number | null;
  stereoToDiscord: boolean;
  stereoToZellous: boolean;
  frameMs: number;
  room: string | null;
  hub: "bridge" | "other" | "none" | "idle";
  otherHubAudio: { bitrateKbps: number | null; stereo: boolean | null; source: string | null } | null;
  policy: { bitrateKbps: number; stereo: boolean; fec: boolean } | null;
  forwarding: { videoSources: number; videoRelays: number; keyframeRequests: number; lowRequests: number } | null;
}

const kbps = (bits: number | null): number | null => (bits ? Math.round(bits / 1000) : null);

export function voiceLimits(input: LimitsInput): Record<string, unknown> {
  const bridgeHub = input.hub === "bridge" || input.hub === "idle";
  const hubAudio = bridgeHub
    ? { forwarding: "unchanged", maxBitrateKbps: input.policy ? input.policy.bitrateKbps : OPUS_MAX_KBPS, stereo: input.policy ? input.policy.stereo : true, source: input.policy ? "room-policy" : "pass-through", listenerPacketSettingsApply: false, packetMs: input.frameMs }
    : (input.hub === "other" && input.otherHubAudio ? { forwarding: "re-encoded-by-that-hub", maxBitrateKbps: input.otherHubAudio.bitrateKbps, stereo: input.otherHubAudio.stereo, source: input.otherHubAudio.source, listenerPacketSettingsApply: null, packetMs: null } : null);
  const picture = bridgeHub
    ? { forwarded: true, forwarding: "unchanged", reencoded: false, codecs: HUB_VIDEO_CODECS, hubBitrateCapKbps: null, senderSizeRateAndCapReachViewers: true, viewerLowData: "when-every-viewer-of-that-sender-asks", viewerFull: "when-any-viewer-of-that-sender-asks", keyframesRelayed: true }
    : { forwarded: null, forwarding: input.hub === "other" ? "decided-by-that-hub" : "direct", reencoded: null, codecs: null, hubBitrateCapKbps: null, senderSizeRateAndCapReachViewers: null, viewerLowData: null, viewerFull: null, keyframesRelayed: null };
  return {
    version: 1,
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
    zellousRoom: { room: input.room, hub: input.hub, acceptsFromZellousMaxKbps: input.policy && bridgeHub ? input.policy.bitrateKbps : OPUS_MAX_KBPS, audio: hubAudio, camera: picture, screenShare: { ...picture, audio: "mixed-into-the-sender-voice" } },
    forwarding: input.forwarding
  };
}
