import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emptyVoiceProof, type VoiceProof } from "./readiness.js";

export const EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FIELDS: Array<keyof VoiceProof> = ["identityCount", "frameCount", "discordToZellousFrames", "zellousToDiscordFrames", "discordToZellousAudible", "zellousToDiscordAudible"];

export interface VoiceEvidence {
  proof: VoiceProof;
  evidenceAt: number;
}

export function evidencePath(stateDir: string): string {
  return join(stateDir, "voice-evidence.json");
}

export function loadEvidence(stateDir: string, nowMs: number = Date.now()): VoiceEvidence | null {
  const path = evidencePath(stateDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { proof?: Partial<VoiceProof>; evidenceAt?: number };
    const evidenceAt = Number(parsed.evidenceAt ?? 0);
    if (!parsed.proof || !(evidenceAt > 0) || nowMs - evidenceAt > EVIDENCE_MAX_AGE_MS || evidenceAt > nowMs + 60000) return null;
    const proof = { ...emptyVoiceProof(), mixedAudio: parsed.proof.mixedAudio === true };
    for (const field of FIELDS) {
      const value = Number(parsed.proof[field] ?? 0);
      if (!Number.isFinite(value) || value < 0) return null;
      (proof as unknown as Record<string, number>)[field] = Math.floor(value);
    }
    return { proof, evidenceAt };
  } catch { return null; }
}

export function saveEvidence(stateDir: string, evidence: VoiceEvidence): void {
  const path = evidencePath(stateDir);
  const temp = path + ".tmp";
  writeFileSync(temp, JSON.stringify(evidence), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
}
