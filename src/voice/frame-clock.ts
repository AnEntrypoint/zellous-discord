const FRAME_SAMPLES = 960;

export function ssrcFor(seed: string): number {
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) hash = Math.imul(hash ^ seed.charCodeAt(index), 16777619) >>> 0;
  return (hash % 0xfffffff) + 1;
}

export class FrameClock {
  private sequence = 0;
  private timestamp = 0;

  constructor(readonly ssrc: number) {}

  next(): { ssrc: number; sequence: number; timestamp: number } {
    const stamp = { ssrc: this.ssrc, sequence: this.sequence, timestamp: this.timestamp };
    this.sequence = (this.sequence + 1) & 0xffff;
    this.timestamp = (this.timestamp + FRAME_SAMPLES) >>> 0;
    return stamp;
  }
}
