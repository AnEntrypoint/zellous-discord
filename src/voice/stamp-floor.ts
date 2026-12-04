import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../state-files.js";

const REPLACEABLE = 30078;
const VOICE_TAGS = ["zellous-voice:", "zellous-rtc:"];
const TRUSTED_AHEAD_S = 3600;

export interface StampedTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
}

export interface SigningAuth {
  sign(template: StampedTemplate): unknown;
}

function stored(path: string, now: number): number {
  try {
    const value = Number(readFileSync(path, "utf8"));
    return Number.isInteger(value) && value <= now + TRUSTED_AHEAD_S ? value : 0;
  } catch {
    return 0;
  }
}

export function continueStamps(auth: SigningAuth, path: string, now: () => number = () => Math.floor(Date.now() / 1000)): void {
  const sign = auth.sign.bind(auth);
  let last = stored(path, now());
  auth.sign = (template) => {
    const d = String(template.tags.find((tag) => tag[0] === "d")?.[1] ?? "");
    if (template.kind !== REPLACEABLE || !VOICE_TAGS.some((prefix) => d.startsWith(prefix))) return sign(template);
    last = Math.max(template.created_at, last + 1);
    writeFileAtomic(path, String(last));
    return sign({ ...template, created_at: last });
  };
}
