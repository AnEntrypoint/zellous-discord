const FULL_SCALE = 32767;
const DEFAULT_KNEE = 24000;
const DEFAULT_CEILING = 28000;
const DEFAULT_OUTPUT = 30800;
const RELEASE_COEFFICIENT = 0.00014;
const RELEASE_FLOOR = 0.0000002;

export interface LimiterStats {
  frames: number;
  limitedFrames: number;
  overSamples: number;
  peakIn: number;
  peakOut: number;
  minGain: number;
}

export class SoftLimiter {
  private kneeStart = DEFAULT_KNEE;
  private ceiling = DEFAULT_CEILING;
  private outputLimit = DEFAULT_OUTPUT;
  private gain = 1;
  private frames = 0;
  private limitedFrames = 0;
  private overSamples = 0;
  private peakIn = 0;
  private peakOut = 0;
  private minGain = 1;

  configure(knee: number, ceiling: number, output: number): void {
    this.kneeStart = knee;
    this.ceiling = ceiling;
    this.outputLimit = output;
  }

  process(mixed: Int32Array, out: Buffer, channels: number): void {
    let peak = 0;
    for (let index = 0; index < mixed.length; index += 1) {
      const magnitude = Math.abs(mixed[index]);
      if (magnitude > peak) peak = magnitude;
    }
    this.frames += 1;
    if (peak > this.peakIn) this.peakIn = peak;
    const target = peak > this.ceiling ? this.ceiling / peak : 1;
    const perFrame = Math.max(1, mixed.length / channels);
    const start = this.gain;
    const attackStep = target < start ? (target - start) / perFrame : 0;
    let gain = start;
    let limited = false;
    let framePeak = 0;
    for (let index = 0; index < mixed.length; index += 1) {
      if (index % channels === 0) {
        if (target < gain) gain = Math.max(target, gain + attackStep);
        else if (gain < 1) gain = Math.min(1, gain + (1 - gain) * RELEASE_COEFFICIENT + RELEASE_FLOOR);
      }
      const raw = mixed[index];
      if (raw > FULL_SCALE || raw < -32768) this.overSamples += 1;
      let value = raw * gain;
      const magnitude = Math.abs(value);
      if (magnitude > this.kneeStart) {
        const room = Math.max(1, this.outputLimit - this.kneeStart);
        value = Math.sign(value) * (this.kneeStart + room * Math.tanh((magnitude - this.kneeStart) / room));
        limited = true;
      }
      if (gain < 0.999) limited = true;
      const rounded = Math.max(-32768, Math.min(FULL_SCALE, Math.round(value)));
      const outMagnitude = Math.abs(rounded);
      if (outMagnitude > framePeak) framePeak = outMagnitude;
      out.writeInt16LE(rounded, index * 2);
    }
    this.gain = gain;
    if (gain < this.minGain) this.minGain = gain;
    if (limited) this.limitedFrames += 1;
    if (framePeak > this.peakOut) this.peakOut = framePeak;
  }

  stats(): LimiterStats {
    return { frames: this.frames, limitedFrames: this.limitedFrames, overSamples: this.overSamples, peakIn: this.peakIn, peakOut: this.peakOut, minGain: Math.round(this.minGain * 1000) / 1000 };
  }
}
