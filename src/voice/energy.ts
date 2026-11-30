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
  probeRatio: number | null;
  recentRms: number;
}

export function goertzelPower(pcm: Buffer, hz: number): { tone: number; total: number } {
  const samples = Math.floor(pcm.length / 4);
  const coefficient = 2 * Math.cos((2 * Math.PI * hz) / 48000);
  let previous = 0;
  let before = 0;
  let total = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = pcm.readInt16LE(index * 4);
    const next = value + coefficient * previous - before;
    before = previous;
    previous = next;
    total += value * value;
  }
  const tone = previous * previous + before * before - coefficient * previous * before;
  return { tone: (2 * tone) / Math.max(samples, 1), total };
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
  private recentLevels: number[] = [];
  private probeTone = 0;
  private probeTotal = 0;

  constructor(private readonly probeHz: number = 0) {}

  observe(pcm: Buffer): void {
    this.packets += 1;
    const rms = pcmRms(pcm);
    if (rms < AUDIBLE_RMS) return;
    this.audible += 1;
    this.lastAudibleAt = Date.now();
    if (rms > this.peakRms) this.peakRms = rms;
    if (this.probeHz > 0) {
      const power = goertzelPower(pcm, this.probeHz);
      this.probeTone += power.tone;
      this.probeTotal += power.total;
    }
    this.recent.push(leftCrossings(pcm));
    if (this.recent.length > WINDOW_FRAMES) this.recent.shift();
    this.recentLevels.push(rms);
    if (this.recentLevels.length > WINDOW_FRAMES) this.recentLevels.shift();
  }

  snapshot(): EnergySnapshot {
    return { packets: this.packets, audible: this.audible, peakRms: Math.round(this.peakRms), dominantHz: estimateHz(this.recent), lastAudibleAgoMs: this.lastAudibleAt === 0 ? null : Date.now() - this.lastAudibleAt, probeRatio: this.probeHz > 0 && this.probeTotal > 0 ? Math.round((this.probeTone / this.probeTotal) * 1000) / 1000 : null, recentRms: this.recentLevels.length === 0 || this.lastAudibleAt === 0 || Date.now() - this.lastAudibleAt > 1000 ? 0 : Math.round(this.recentLevels.reduce((sum, level) => sum + level, 0) / this.recentLevels.length) };
  }
}
