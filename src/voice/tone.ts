import { appendBounded } from "../state-files.js";
import OpusScript from "opusscript";
import type { OpusMixer } from "./mixer.js";

const FRAME_SAMPLES = 960;
const FRAME_MS = 20;
export const TONE_SOURCE_ID = "test-tone";
const MIN_INTERVAL_MS = 5000;
const MAX_BURST_MS = 5000;

export interface ToneState {
  enabled: boolean;
  hz: number;
  burstMs: number;
  intervalMs: number;
  bursts: number;
  frames: number;
}

export class ToneInjector {
  private readonly encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  private readonly burstMs: number;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private bursts = 0;
  private frames = 0;
  logFailures = 0;
  private phase = 0;

  constructor(private readonly mixer: OpusMixer, private readonly hz: number, burstMs: number, intervalMs: number, private readonly gate: () => boolean = () => true, private readonly logPath: string | null = null, private readonly snapshot: () => Record<string, unknown> = () => ({})) {
    this.burstMs = Math.min(Math.max(burstMs, FRAME_MS), MAX_BURST_MS);
    this.intervalMs = Math.max(intervalMs, MIN_INTERVAL_MS);
  }

  start(): void {
    if (this.timer || this.hz <= 0) return;
    this.timer = setInterval(() => { if (this.gate()) this.burst(); }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.encoder.delete();
  }

  private burst(): void {
    this.bursts += 1;
    const burst = this.bursts;
    const startMs = Date.now();
    const startSnapshot = this.snapshot();
    let remaining = Math.round(this.burstMs / FRAME_MS);
    const pacer = setInterval(() => {
      remaining -= 1;
      if (remaining < 0) {
        clearInterval(pacer);
        if (this.logPath) { try { appendBounded(this.logPath, JSON.stringify({ burst, hz: this.hz, startMs, startIso: new Date(startMs).toISOString(), endMs: Date.now(), endIso: new Date().toISOString(), start: startSnapshot, end: this.snapshot() }) + "\n", 1024 * 1024); } catch { this.logFailures += 1; } }
        return;
      }
      const pcm = Buffer.alloc(FRAME_SAMPLES * 4);
      for (let sample = 0; sample < FRAME_SAMPLES; sample += 1) {
        const value = Math.round(9000 * Math.sin(this.phase));
        this.phase += (2 * Math.PI * this.hz) / 48000;
        pcm.writeInt16LE(value, sample * 4);
        pcm.writeInt16LE(value, sample * 4 + 2);
      }
      this.phase %= 2 * Math.PI;
      this.mixer.push(TONE_SOURCE_ID, Buffer.from(this.encoder.encode(pcm, FRAME_SAMPLES)), true);
      this.frames += 1;
    }, FRAME_MS);
    pacer.unref();
  }

  state(): ToneState {
    return { enabled: this.timer !== null, hz: this.hz, burstMs: this.burstMs, intervalMs: this.intervalMs, bursts: this.bursts, frames: this.frames };
  }
}
