export interface ActivitySample {
  at: number;
  discordPackets: number;
  discordFrames: number;
  zellousPackets: number;
  zellousFrames: number;
}

export interface SessionView {
  connection: string;
  humanCount: number;
}

export type VoiceActivityState = "unavailable" | "idle" | "active" | "broken";

export type ZellousPathState = "NO_ZELLOUS_USER" | "ZELLOUS_PEER_NOT_CONNECTED" | "OBSERVING" | "ZELLOUS_NO_PACKETS" | "ZELLOUS_SPEAKER_MODERATED" | "ZELLOUS_TO_DISCORD_STALLED" | "FLOWING";

export interface VoiceActivity {
  state: VoiceActivityState;
  reason: string;
  humans: number;
  zellousHumans?: number;
  zellousToDiscord?: ZellousPathState;
}

export const ACTIVITY_WINDOW_MS = 30000;
export const ACTIVITY_MIN_SPAN_MS = 10000;
export const STALL_MIN_PACKETS = 50;
export const JOIN_GRACE_MS = 20000;

export interface ActivityInput {
  pendingHumans?: number;
  pendingForMs?: number;
  joinGraceMs?: number;
  poolState: string;
  sessions: SessionView[];
  bridgeConnected: boolean;
  samples: ActivitySample[];
  now: number;
}

export function classifyVoice(input: ActivityInput): VoiceActivity {
  const pending = input.pendingHumans ?? 0;
  const humans = input.sessions.reduce((sum, session) => sum + session.humanCount, 0);
  if (input.poolState === "absent") return { state: "unavailable", reason: "VOICE_POOL_ABSENT", humans };
  if (input.poolState === "unusable") return { state: "unavailable", reason: "VOICE_TOKENS_UNUSABLE", humans };
  if (humans === 0 && pending > 0) return (input.pendingForMs ?? 0) < (input.joinGraceMs ?? JOIN_GRACE_MS) ? { state: "idle", reason: "JOINING", humans: pending } : { state: "broken", reason: "DISCORD_JOIN_STALLED", humans: pending };
  if (humans === 0) return { state: "idle", reason: "NO_HUMANS", humans };
  if (input.sessions.some((session) => session.connection !== "ready")) return { state: "broken", reason: "DISCORD_CONNECTION_DOWN", humans };
  if (!input.bridgeConnected) return { state: "broken", reason: "ZELLOUS_BRIDGE_ABSENT", humans };
  const recent = input.samples.filter((sample) => input.now - sample.at <= ACTIVITY_WINDOW_MS);
  if (recent.length < 2) return { state: "idle", reason: "OBSERVING", humans };
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (last.at - first.at < ACTIVITY_MIN_SPAN_MS) return { state: "idle", reason: "OBSERVING", humans };
  const discordPackets = last.discordPackets - first.discordPackets;
  const discordFrames = last.discordFrames - first.discordFrames;
  const zellousPackets = last.zellousPackets - first.zellousPackets;
  const zellousFrames = last.zellousFrames - first.zellousFrames;
  if (discordPackets >= STALL_MIN_PACKETS && discordFrames * 4 < discordPackets) return { state: "broken", reason: "DISCORD_TO_ZELLOUS_STALLED", humans };
  if (zellousPackets >= STALL_MIN_PACKETS && zellousFrames * 4 < zellousPackets) return { state: "broken", reason: "ZELLOUS_TO_DISCORD_STALLED", humans };
  if (discordPackets > 0 || zellousPackets > 0) return { state: "active", reason: "FRAMES_FLOWING", humans };
  return { state: "idle", reason: "NO_SPEECH", humans };
}

export function zellousPath(zellousHumans: number, connectedPeers: number, samples: ActivitySample[], now: number, moderatedSpeakers: number = 0): ZellousPathState {
  if (zellousHumans === 0) return "NO_ZELLOUS_USER";
  if (connectedPeers === 0) return "ZELLOUS_PEER_NOT_CONNECTED";
  const recent = samples.filter((sample) => now - sample.at <= ACTIVITY_WINDOW_MS);
  if (recent.length < 2 || recent[recent.length - 1].at - recent[0].at < ACTIVITY_MIN_SPAN_MS) return "OBSERVING";
  const packets = recent[recent.length - 1].zellousPackets - recent[0].zellousPackets;
  const frames = recent[recent.length - 1].zellousFrames - recent[0].zellousFrames;
  if (packets === 0) return moderatedSpeakers > 0 ? "ZELLOUS_SPEAKER_MODERATED" : "ZELLOUS_NO_PACKETS";
  return packets >= STALL_MIN_PACKETS && frames * 4 < packets ? "ZELLOUS_TO_DISCORD_STALLED" : "FLOWING";
}

export function healthStatus(degradedFeatures: string[], activity: VoiceActivity, stopping: boolean): "ok" | "degraded-idle" | "degraded" | "stopping" {
  if (stopping) return "stopping";
  if (degradedFeatures.length === 0) return "ok";
  const onlyVoice = degradedFeatures.every((feature) => feature === "per-user-voice-reflection");
  return onlyVoice && activity.state === "idle" ? "degraded-idle" : "degraded";
}
