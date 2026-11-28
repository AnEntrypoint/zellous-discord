import OpusScript from "opusscript";

const FRAME_SAMPLES = 960;
const CHANNELS = 2;
const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2;
const MAX_QUEUED_FRAMES = 12;
export const AUDIBLE_RMS = 200;

export function pcmRms(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index += 1) { const value = pcm.readInt16LE(index * 2); sum += value * value; }
  return Math.sqrt(sum / samples);
}

interface MixerSource {
  decoder: OpusScript;
  pcm: Buffer;
}

export interface MixerCounters {
  packetsIn: number;
  framesOut: number;
  sources: number;
  audiblePacketsIn: number;
  audibleFramesOut: number;
  peakRmsOut: number;
}

export class OpusMixer {
  private readonly sources = new Map<string, MixerSource>();
  private readonly encoder = new OpusScript(48000, CHANNELS, OpusScript.Application.AUDIO);
  private timer: NodeJS.Timeout | null = null;
  private packetsIn = 0;
  private framesOut = 0;
  private audiblePacketsIn = 0;
  private audibleFramesOut = 0;
  private peakRmsOut = 0;
  private readonly verifier = new OpusScript(48000, CHANNELS, OpusScript.Application.AUDIO);

  constructor(private readonly emit: (opus: Buffer, activeSources: number) => void, private readonly tickMs: number = 20) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const source of this.sources.values()) source.decoder.delete();
    this.sources.clear();
    this.encoder.delete();
    this.verifier.delete();
  }

  push(sourceId: string, opus: Buffer): void {
    let source = this.sources.get(sourceId);
    if (!source) {
      source = { decoder: new OpusScript(48000, CHANNELS, OpusScript.Application.AUDIO), pcm: Buffer.alloc(0) };
      this.sources.set(sourceId, source);
    }
    let decoded: Buffer;
    try { decoded = source.decoder.decode(opus); } catch { return; }
    this.packetsIn += 1;
    if (pcmRms(decoded) >= AUDIBLE_RMS) this.audiblePacketsIn += 1;
    source.pcm = Buffer.concat([source.pcm, decoded]);
    const limit = MAX_QUEUED_FRAMES * FRAME_BYTES;
    if (source.pcm.length > limit) source.pcm = source.pcm.subarray(source.pcm.length - limit);
  }

  drop(sourceId: string): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.decoder.delete();
    this.sources.delete(sourceId);
  }

  private tick(): void {
    const mixed = new Int32Array(FRAME_SAMPLES * CHANNELS);
    let active = 0;
    for (const source of this.sources.values()) {
      if (source.pcm.length < FRAME_BYTES) continue;
      const frame = source.pcm.subarray(0, FRAME_BYTES);
      source.pcm = source.pcm.subarray(FRAME_BYTES);
      for (let index = 0; index < mixed.length; index += 1) mixed[index] += frame.readInt16LE(index * 2);
      active += 1;
    }
    if (active === 0) return;
    const out = Buffer.alloc(FRAME_BYTES);
    for (let index = 0; index < mixed.length; index += 1) out.writeInt16LE(Math.max(-32768, Math.min(32767, mixed[index])), index * 2);
    let encoded: Buffer;
    try { encoded = this.encoder.encode(out, FRAME_SAMPLES); } catch { return; }
    const packet = Buffer.from(encoded);
    this.framesOut += 1;
    try {
      const rms = pcmRms(this.verifier.decode(packet));
      if (rms >= AUDIBLE_RMS) this.audibleFramesOut += 1;
      if (rms > this.peakRmsOut) this.peakRmsOut = rms;
    } catch {}
    this.emit(packet, active);
  }

  counters(): MixerCounters {
    return { packetsIn: this.packetsIn, framesOut: this.framesOut, sources: this.sources.size, audiblePacketsIn: this.audiblePacketsIn, audibleFramesOut: this.audibleFramesOut, peakRmsOut: Math.round(this.peakRmsOut) };
  }
}
