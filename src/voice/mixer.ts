import OpusScript from "opusscript";
import { AUDIBLE_RMS, EnergyMeter, pcmRms, type EnergySnapshot } from "./energy.js";
import { SoftLimiter, type LimiterStats } from "./limiter.js";

const FRAME_SAMPLES = 960;
const CHANNELS = 2;
const FRAME_BYTES = FRAME_SAMPLES * CHANNELS * 2;
const MAX_QUEUED_FRAMES = 12;

interface MixerSource {
  decoder: OpusScript | null;
  pcm: Buffer;
  meter: EnergyMeter;
  synthetic: boolean;
  bytes: number;
  pcmBytes: number;
  lastToc: number;
  lastPushAt: number;
  agcGain: number;
}

export interface AgcOptions {
  targetRms: number;
  gateRms: number;
  maxGain: number;
}

export interface MixerCounters {
  packetsIn: number;
  framesOut: number;
  sources: number;
  audiblePacketsIn: number;
  audibleFramesOut: number;
  peakRmsOut: number;
  output: EnergySnapshot;
  syntheticFramesOut: number;
  limiter: LimiterStats;
  silencedPackets: number;
  sweptSources: number;
  perSource: Record<string, EnergySnapshot & { synthetic: boolean; avgOpusBytes: number; avgPcmBytes: number; lastToc: number; agcGain: number }>;
}

export class OpusMixer {
  private readonly sources = new Map<string, MixerSource>();
  private readonly encoder = new OpusScript(48000, CHANNELS, OpusScript.Application.AUDIO);
  private timer: NodeJS.Timeout | null = null;
  private packetsIn = 0;
  private framesOut = 0;
  verifyFailures = 0;
  private audiblePacketsIn = 0;
  private audibleFramesOut = 0;
  private peakRmsOut = 0;
  private readonly outputMeter: EnergyMeter;
  private readonly verifier = new OpusScript(48000, CHANNELS, OpusScript.Application.AUDIO);

  private syntheticFramesOut = 0;
  private readonly limiter = new SoftLimiter();
  private readonly silencedUntil = new Map<string, number>();
  silencedPackets = 0;

  sweptSources = 0;

  constructor(private readonly emit: (opus: Buffer, activeSources: number, realSources: number) => void, private readonly tickMs: number = 20, private readonly probeHz: number = 0, private readonly idleMs: number = 15000, private readonly agc: AgcOptions | null = null) {
    this.outputMeter = new EnergyMeter(probeHz);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.tickMs);
  }

  private stopped = false;

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const source of this.sources.values()) source.decoder?.delete();
    this.sources.clear();
    this.encoder.delete();
    this.verifier.delete();
  }

  silence(sourceId: string, ms: number): void {
    const until = Date.now() + ms;
    if (until > (this.silencedUntil.get(sourceId) ?? 0)) this.silencedUntil.set(sourceId, until);
    const source = this.sources.get(sourceId);
    if (source) source.pcm = Buffer.alloc(0);
  }

  isSilenced(sourceId: string): boolean {
    const until = this.silencedUntil.get(sourceId);
    if (until === undefined) return false;
    if (Date.now() >= until) { this.silencedUntil.delete(sourceId); return false; }
    return true;
  }

  push(sourceId: string, opus: Buffer, synthetic: boolean = false): void {
    if (this.isSilenced(sourceId)) { this.silencedPackets += 1; return; }
    let source = this.sources.get(sourceId);
    if (!source) {
      source = { decoder: new OpusScript(48000, CHANNELS, OpusScript.Application.AUDIO), pcm: Buffer.alloc(0), meter: new EnergyMeter(this.probeHz), synthetic, bytes: 0, pcmBytes: 0, lastToc: 0, lastPushAt: Date.now(), agcGain: 1 };
      this.sources.set(sourceId, source);
    }
    if (!source.decoder) return;
    let decoded: Buffer;
    try { decoded = source.decoder.decode(opus); } catch { return; }
    this.packetsIn += 1;
    source.lastPushAt = Date.now();
    source.meter.observe(decoded);
    source.bytes += opus.length;
    source.pcmBytes += decoded.length;
    source.lastToc = opus[0] ?? 0;
    if (!synthetic && pcmRms(decoded) >= AUDIBLE_RMS) this.audiblePacketsIn += 1;
    source.pcm = Buffer.concat([source.pcm, decoded]);
    const limit = MAX_QUEUED_FRAMES * FRAME_BYTES;
    if (source.pcm.length > limit) source.pcm = source.pcm.subarray(source.pcm.length - limit);
  }

  pushPcm(sourceId: string, pcm: Buffer, synthetic: boolean = true): boolean {
    let source = this.sources.get(sourceId);
    if (!source) {
      source = { decoder: null, pcm: Buffer.alloc(0), meter: new EnergyMeter(this.probeHz), synthetic, bytes: 0, pcmBytes: 0, lastToc: 0, lastPushAt: Date.now(), agcGain: 1 };
      this.sources.set(sourceId, source);
    }
    if (source.decoder) return false;
    if (source.pcm.length + pcm.length > MAX_QUEUED_FRAMES * FRAME_BYTES) return false;
    this.packetsIn += 1;
    source.lastPushAt = Date.now();
    source.meter.observe(pcm);
    source.pcmBytes += pcm.length;
    source.pcm = Buffer.concat([source.pcm, pcm]);
    return true;
  }

  drop(sourceId: string): void {
    const source = this.sources.get(sourceId);
    if (!source) return;
    source.decoder?.delete();
    this.sources.delete(sourceId);
  }

  private sweep(): void {
    const cutoff = Date.now() - this.idleMs;
    for (const [id, source] of this.sources) {
      if (source.lastPushAt >= cutoff || source.pcm.length >= FRAME_BYTES) continue;
      source.decoder?.delete();
      this.sources.delete(id);
      this.sweptSources += 1;
    }
  }

  private tick(): void {
    this.sweep();
    const mixed = new Int32Array(FRAME_SAMPLES * CHANNELS);
    const real = new Int32Array(FRAME_SAMPLES * CHANNELS);
    let active = 0;
    let realActive = 0;
    for (const source of this.sources.values()) {
      if (source.pcm.length < FRAME_BYTES) continue;
      const frame = source.pcm.subarray(0, FRAME_BYTES);
      source.pcm = source.pcm.subarray(FRAME_BYTES);
      let gain = 1;
      if (this.agc && !source.synthetic) {
        const level = pcmRms(frame);
        if (level >= this.agc.gateRms) {
          const wanted = Math.min(this.agc.maxGain, Math.max(1, this.agc.targetRms / level));
          source.agcGain += (wanted - source.agcGain) * (wanted < source.agcGain ? 0.4 : 0.03);
        } else source.agcGain += (1 - source.agcGain) * 0.002;
        gain = source.agcGain;
      }
      for (let index = 0; index < mixed.length; index += 1) {
        const sample = gain === 1 ? frame.readInt16LE(index * 2) : Math.round(frame.readInt16LE(index * 2) * gain);
        mixed[index] += sample;
        if (!source.synthetic) real[index] += sample;
      }
      active += 1;
      if (!source.synthetic) realActive += 1;
    }
    if (active === 0) return;
    const out = Buffer.alloc(FRAME_BYTES);
    this.limiter.process(mixed, out, CHANNELS);
    let encoded: Buffer;
    try { encoded = this.encoder.encode(out, FRAME_SAMPLES); } catch { return; }
    const packet = Buffer.from(encoded);
    this.framesOut += 1;
    try {
      const verified = this.verifier.decode(packet);
      this.outputMeter.observe(verified);
      const rms = pcmRms(verified);
      let realSquares = 0;
      for (let index = 0; index < real.length; index += 1) realSquares += real[index] * real[index];
      if (realActive > 0 && Math.sqrt(realSquares / real.length) >= AUDIBLE_RMS && rms >= AUDIBLE_RMS) this.audibleFramesOut += 1;
      if (realActive < active) this.syntheticFramesOut += 1;
      if (rms > this.peakRmsOut) this.peakRmsOut = rms;
    } catch { this.verifyFailures += 1; }
    this.emit(packet, active, realActive);
  }

  counters(): MixerCounters {
    return { packetsIn: this.packetsIn, framesOut: this.framesOut, sources: this.sources.size, audiblePacketsIn: this.audiblePacketsIn, audibleFramesOut: this.audibleFramesOut, peakRmsOut: Math.round(this.peakRmsOut), output: this.outputMeter.snapshot(), syntheticFramesOut: this.syntheticFramesOut, limiter: this.limiter.stats(), silencedPackets: this.silencedPackets, sweptSources: this.sweptSources, perSource: Object.fromEntries([...this.sources.entries()].map(([id, source]) => { const snapshot = source.meter.snapshot(); return [id.slice(0, 8), { ...snapshot, synthetic: source.synthetic, avgOpusBytes: snapshot.packets === 0 ? 0 : Math.round(source.bytes / snapshot.packets), avgPcmBytes: snapshot.packets === 0 ? 0 : Math.round(source.pcmBytes / snapshot.packets), lastToc: source.lastToc, agcGain: Math.round(source.agcGain * 100) / 100 }]; })) };
  }
}
