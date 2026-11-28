import type { Config } from "../config.js";

export interface VoiceProof {
  identityCount: number;
  frameCount: number;
  discordToZellousFrames: number;
  zellousToDiscordFrames: number;
  discordToZellousAudible: number;
  zellousToDiscordAudible: number;
  mixedAudio: boolean;
}

export interface VoiceReadiness {
  complete: boolean;
  degraded: boolean;
  reason: string;
  voiceTokenCount: number;
  voicePoolState: "absent" | "unusable" | "ready";
  voiceReflectionComplete: boolean;
  identityCount: number;
  frameCount: number;
}

export function mergeVoiceProof(live: VoiceProof, carried: VoiceProof | null): VoiceProof {
  if (!carried) return live;
  return {
    identityCount: Math.max(live.identityCount, carried.identityCount),
    frameCount: Math.max(live.frameCount, carried.frameCount),
    discordToZellousFrames: Math.max(live.discordToZellousFrames, carried.discordToZellousFrames),
    zellousToDiscordFrames: Math.max(live.zellousToDiscordFrames, carried.zellousToDiscordFrames),
    discordToZellousAudible: Math.max(live.discordToZellousAudible, carried.discordToZellousAudible),
    zellousToDiscordAudible: Math.max(live.zellousToDiscordAudible, carried.zellousToDiscordAudible),
    mixedAudio: live.mixedAudio || carried.mixedAudio
  };
}

export function emptyVoiceProof(): VoiceProof {
  return { identityCount: 0, frameCount: 0, discordToZellousFrames: 0, zellousToDiscordFrames: 0, discordToZellousAudible: 0, zellousToDiscordAudible: 0, mixedAudio: false };
}

export function voiceReadiness(config: Config, proof: VoiceProof, usableIdentities: number | null = null): VoiceReadiness {
  const usable = usableIdentities === null ? config.voiceTokens.length : usableIdentities;
  const complete = usable >= 1 && config.privilegedIntentsEnabled && proof.identityCount >= 1 && proof.frameCount >= 2 && proof.discordToZellousFrames > 0 && proof.zellousToDiscordFrames > 0 && proof.discordToZellousAudible > 0 && proof.zellousToDiscordAudible > 0;
  let reason = "VOICE_AUDIO_PROVEN";
  if (config.voiceTokens.length === 0) reason = "VOICE_POOL_ABSENT";
  else if (usable === 0) reason = "VOICE_TOKENS_UNUSABLE";
  else if (!config.privilegedIntentsEnabled) reason = "PRIVILEGED_INTENTS_ABSENT";
  else if (proof.identityCount < 1 || proof.frameCount < 2 || proof.discordToZellousFrames === 0 || proof.zellousToDiscordFrames === 0) reason = "VOICE_FRAMES_UNPROVEN";
  else if (proof.discordToZellousAudible === 0 && proof.zellousToDiscordAudible === 0) reason = "VOICE_AUDIO_SILENT";
  else if (proof.discordToZellousAudible === 0) reason = "VOICE_AUDIO_SILENT_DISCORD_TO_ZELLOUS";
  else if (proof.zellousToDiscordAudible === 0) reason = "VOICE_AUDIO_SILENT_ZELLOUS_TO_DISCORD";
  const voicePoolState = config.voiceTokens.length === 0 ? "absent" : usable === 0 ? "unusable" : "ready";
  return { complete, degraded: !complete, reason, voiceTokenCount: config.voiceTokens.length, voicePoolState, voiceReflectionComplete: complete, identityCount: proof.identityCount, frameCount: proof.frameCount };
}
