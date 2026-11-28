export const AUDIBLE_RMS = 200;

export function pcmRms(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index += 1) { const value = pcm.readInt16LE(index * 2); sum += value * value; }
  return Math.sqrt(sum / samples);
}

const WINDOW_FRAMES = 50;

export interface EnergySnapshot {
  packets: number;
  audible: number;
  peakRms: number;
  dominantHz: number | null;
  lastAudibleAgoMs: number | null;
}

export function estimateHz(frames: Array<{ crossings: number; samples: number }>): number | null {
  const samples = frames.reduce(function(sum, frame) { return sum + frame.samples; }, 0);
  if (samples < 4800) return null;
  const crossings = frames.reduce(function(sum, frame) { return sum + frame.crossings; }, 0);
  return Math.round(crossings / 2 / (samples / 48000));
}

function leftCrossings(pcm: Buffer): { crossings: number; samples: number } {
  const samples = Math.floor(pcm.length / 4);
  let crossings = 0;
  let previous = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = pcm.readInt16LE(index * 4);
    if (index > 0 && ((previous < 0 && value >= 0) || (previous >= 0 && value < 0))) crossings += 1;
    previous = value;
  }
  return { crossings, samples };
}

export class EnergyMeter {
  private packets = 0;
  private audible = 0;
  private peakRms = 0;
  private lastAudibleAt = 0;
  private recent: Array<{ crossings: number; samples: number }> = [];

  observe(pcm: Buffer): void {
    this.packets += 1;
    const rms = pcmRms(pcm);
    if (rms < AUDIBLE_RMS) return;
    this.audible += 1;
    this.lastAudibleAt = Date.now();
    if (rms > this.peakRms) this.peakRms = rms;
    this.recent.push(leftCrossings(pcm));
    if (this.recent.length > WINDOW_FRAMES) this.recent.shift();
  }

  snapshot(): EnergySnapshot {
    return { packets: this.packets, audible: this.audible, peakRms: Math.round(this.peakRms), dominantHz: estimateHz(this.recent), lastAudibleAgoMs: this.lastAudibleAt === 0 ? null : Date.now() - this.lastAudibleAt };
  }
}
