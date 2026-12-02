import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { MetricSample } from "../observability.js";

export type SettingValue = number | boolean | string;

export interface SettingDef {
  key: string;
  type: "int" | "float" | "bool" | "enum";
  default: SettingValue;
  min?: number;
  max?: number;
  zeroMeansFollow?: boolean;
  values?: string[];
  unit: string;
  group: "opus" | "mix" | "limiter" | "makeup" | "radio" | "soundboard";
  description: string;
}

export const AUDIO_SETTINGS: SettingDef[] = [
  { key: "opusBitrateDiscordToZellous", type: "int", default: 0, min: 6000, max: 510000, zeroMeansFollow: true, unit: "bit/s", group: "opus", description: "Opus bitrate of the mix sent to Zellous; 0 follows the Discord bitrate limit read from REST (the guild tier maximum: 96000, 128000, 256000 or 384000; 96000 when unknown)" },
  { key: "opusBitrateZellousToDiscord", type: "int", default: 0, min: 6000, max: 510000, zeroMeansFollow: true, unit: "bit/s", group: "opus", description: "Opus bitrate of the mix sent to Discord; 0 follows the Discord bitrate limit read from REST (the guild tier maximum), not the lower value a channel is currently set to" },
  { key: "opusComplexity", type: "int", default: 10, min: 0, max: 10, unit: "", group: "opus", description: "encoder complexity, 10 is the best quality" },
  { key: "opusStereo", type: "bool", default: true, unit: "", group: "opus", description: "stereo output; off forces the encoder to mono (a room quality policy can override it)" },
  { key: "roomPolicyApplyTo", type: "enum", default: "zellous", values: ["zellous", "both", "off"], unit: "", group: "opus", description: "which mix a Zellous room quality policy from the owner or an admin applies to: zellous is the mix sent into the Zellous room, both adds the mix sent to Discord, off ignores policies" },
  { key: "opusFec", type: "bool", default: true, unit: "", group: "opus", description: "in-band forward error correction" },
  { key: "opusPacketLossPct", type: "int", default: 5, min: 0, max: 100, unit: "%", group: "opus", description: "expected packet loss the encoder plans for; FEC only spends bits when this is above 0" },
  { key: "opusDtx", type: "bool", default: false, unit: "", group: "opus", description: "discontinuous transmission, off keeps a steady stream" },
  { key: "opusVbr", type: "bool", default: true, unit: "", group: "opus", description: "variable bitrate; off gives constant bitrate" },
  { key: "opusConstrainedVbr", type: "bool", default: true, unit: "", group: "opus", description: "keep the variable bitrate at or under the target, which is the Discord channel bitrate by default; off lets quality peaks borrow bits and measured about 1.3 times the target on complex audio" },
  { key: "opusSignal", type: "enum", default: "auto", values: ["auto", "voice", "music"], unit: "", group: "opus", description: "signal type hint to the encoder" },
  { key: "opusBandwidth", type: "enum", default: "full", values: ["narrow", "medium", "wide", "superwide", "full"], unit: "", group: "opus", description: "highest audio bandwidth: narrow 4 kHz, medium 6, wide 8, superwide 12, full 20 kHz" },
  { key: "opusApplication", type: "enum", default: "audio", values: ["audio", "voip", "lowdelay"], unit: "", group: "opus", description: "encoder application, changing it recreates the encoder" },
  { key: "queueFrames", type: "int", default: 12, min: 2, max: 100, unit: "20 ms frames", group: "mix", description: "most decoded audio queued per source before the oldest is dropped (the jitter buffer ceiling)" },
  { key: "prebufferFrames", type: "int", default: 0, min: 0, max: 20, unit: "20 ms frames", group: "mix", description: "frames a source must have queued before it is mixed, rebuilt after every underrun; trades delay for smoothness" },
  { key: "outputGainDbDiscordToZellous", type: "float", default: 0, min: -24, max: 24, unit: "dB", group: "mix", description: "master gain on the mix sent to Zellous, before the limiter" },
  { key: "outputGainDbZellousToDiscord", type: "float", default: 0, min: -24, max: 24, unit: "dB", group: "mix", description: "master gain on the mix sent to Discord, before the limiter" },
  { key: "limiterKnee", type: "int", default: 24000, min: 1000, max: 32767, unit: "sample", group: "limiter", description: "level where the soft limiter begins" },
  { key: "limiterCeiling", type: "int", default: 28000, min: 1000, max: 32767, unit: "sample", group: "limiter", description: "level the limiter holds the mix under" },
  { key: "limiterOutput", type: "int", default: 30800, min: 1000, max: 32767, unit: "sample", group: "limiter", description: "hard output limit after the limiter" },
  { key: "agcTargetRms", type: "int", default: 4500, min: 0, max: 12000, unit: "rms", group: "makeup", description: "makeup gain target for Discord speech sent to Zellous; 0 turns it off" },
  { key: "agcGateRms", type: "int", default: 400, min: 0, max: 4000, unit: "rms", group: "makeup", description: "frames quieter than this are not boosted" },
  { key: "agcMaxGain", type: "float", default: 3, min: 1, max: 16, unit: "x", group: "makeup", description: "largest makeup gain" },
  { key: "radioGain", type: "float", default: 1, min: 0, max: 4, unit: "x", group: "radio", description: "bridge side multiplier on the radio volume the owner signed" },
  { key: "radioResampler", type: "enum", default: "swr", values: ["swr", "soxr"], unit: "", group: "radio", description: "ffmpeg resampler for radio audio, soxr is the higher quality one" },
  { key: "joinChime", type: "bool", default: false, unit: "", group: "soundboard", description: "short two note chime into the bridged voice channel when someone joins or leaves" },
  { key: "clipGain", type: "float", default: 1, min: 0, max: 4, unit: "x", group: "soundboard", description: "bridge side multiplier on the volume of every /sb clip" },
  { key: "clipMaxMs", type: "int", default: 15000, min: 1000, max: 120000, unit: "ms", group: "soundboard", description: "longest /sb clip decoded" },
  { key: "clipMaxBytes", type: "int", default: 1048576, min: 65536, max: 16777216, unit: "bytes", group: "soundboard", description: "largest /sb clip blob fetched" }
];

const BY_KEY = new Map(AUDIO_SETTINGS.map((def) => [def.key, def]));

export function settingEnvName(key: string): string {
  return "AUDIO_" + key.replace(/([A-Z])/g, "_$1").toUpperCase();
}

export function parseSetting(def: SettingDef, raw: unknown): { ok: true; value: SettingValue } | { ok: false; error: string } {
  if (def.type === "bool") {
    if (raw === true || raw === "true" || raw === "1" || raw === 1) return { ok: true, value: true };
    if (raw === false || raw === "false" || raw === "0" || raw === 0) return { ok: true, value: false };
    return { ok: false, error: def.key + " must be true or false" };
  }
  if (def.type === "enum") {
    const text = String(raw);
    return def.values?.includes(text) ? { ok: true, value: text } : { ok: false, error: def.key + " must be one of " + String(def.values?.join(", ")) };
  }
  const number = typeof raw === "number" ? raw : (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN);
  if (!Number.isFinite(number)) return { ok: false, error: def.key + " must be a number" };
  if (def.type === "int" && !Number.isInteger(number)) return { ok: false, error: def.key + " must be an integer" };
  if (def.zeroMeansFollow && number === 0) return { ok: true, value: 0 };
  if (def.min !== undefined && number < def.min) return { ok: false, error: def.key + " must be at least " + String(def.min) + (def.zeroMeansFollow ? " (or 0 to follow the channel)" : "") };
  if (def.max !== undefined && number > def.max) return { ok: false, error: def.key + " must be at most " + String(def.max) };
  return { ok: true, value: number };
}

export function crossCheck(values: Record<string, SettingValue>): string[] {
  const errors: string[] = [];
  if (Number(values.limiterKnee) > Number(values.limiterCeiling)) errors.push("limiterKnee must not exceed limiterCeiling");
  if (Number(values.limiterCeiling) > Number(values.limiterOutput)) errors.push("limiterCeiling must not exceed limiterOutput");
  if (Number(values.prebufferFrames) > Number(values.queueFrames)) errors.push("prebufferFrames must not exceed queueFrames");
  return errors;
}

export type SettingSource = "default" | "env" | "runtime";

export interface PolicyApplied {
  roomId: string;
  bitrateKbps: number;
  stereo: boolean;
  fec: boolean;
  signer: string;
  createdAt: number;
}

export interface EffectiveEncode {
  bitrate: number;
  forceMono: boolean;
  fec: boolean;
  source: { bitrate: "policy" | "setting" | "discord-limit" | "default"; stereo: "policy" | "setting" | "default"; fec: "policy" | "setting" | "default" };
}

export class AudioSettings {
  private readonly base: Record<string, SettingValue> = {};
  private readonly baseSource: Record<string, SettingSource> = {};
  private readonly overrides: Record<string, SettingValue> = {};
  private readonly listeners = new Set<(changed: string[]) => void>();
  private channelBitrate = 0;
  private tierLimit = 0;
  private policy: PolicyApplied | null = null;
  version = 1;
  updatedAt: string | null = null;
  changes = 0;
  rejected = 0;

  constructor(private readonly path: string | null = null, environment: Record<string, string | undefined> = {}, defaults: Record<string, SettingValue> = {}) {
    for (const def of AUDIO_SETTINGS) {
      this.base[def.key] = def.default;
      this.baseSource[def.key] = "default";
      if (defaults[def.key] !== undefined) {
        const parsed = parseSetting(def, defaults[def.key]);
        if (!parsed.ok) throw new Error(parsed.error);
        this.base[def.key] = parsed.value;
        this.baseSource[def.key] = "env";
      }
      const fromEnv = environment[settingEnvName(def.key)];
      if (fromEnv !== undefined && fromEnv !== "") {
        const parsed = parseSetting(def, fromEnv);
        if (!parsed.ok) throw new Error(settingEnvName(def.key) + ": " + parsed.error);
        this.base[def.key] = parsed.value;
        this.baseSource[def.key] = "env";
      }
    }
    const errors = crossCheck(this.base);
    if (errors.length > 0) throw new Error("audio settings: " + errors.join("; "));
    this.load();
  }

  private load(): void {
    if (!this.path || !existsSync(this.path)) return;
    try {
      const stored = JSON.parse(readFileSync(this.path, "utf8")) as { v?: number; values?: Record<string, unknown>; updatedAt?: string };
      if (stored.v !== 1 || typeof stored.values !== "object" || stored.values === null) return;
      const candidate: Record<string, SettingValue> = {};
      for (const [key, raw] of Object.entries(stored.values)) {
        const def = BY_KEY.get(key);
        if (!def) continue;
        const parsed = parseSetting(def, raw);
        if (parsed.ok) candidate[key] = parsed.value;
      }
      if (crossCheck({ ...this.base, ...candidate }).length === 0) Object.assign(this.overrides, candidate);
      this.updatedAt = stored.updatedAt ?? null;
    } catch { return; }
  }

  private save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = this.path + ".tmp";
    writeFileSync(temporary, JSON.stringify({ v: 1, updatedAt: this.updatedAt, values: this.overrides }), { mode: 0o600 });
    renameSync(temporary, this.path);
    chmodSync(this.path, 0o600);
  }

  get(key: string): SettingValue {
    return key in this.overrides ? this.overrides[key] : this.base[key];
  }

  num(key: string): number {
    return Number(this.get(key));
  }

  bool(key: string): boolean {
    return this.get(key) === true;
  }

  text(key: string): string {
    return String(this.get(key));
  }

  merged(): Record<string, SettingValue> {
    const out: Record<string, SettingValue> = {};
    for (const def of AUDIO_SETTINGS) out[def.key] = this.get(def.key);
    return out;
  }

  setDiscordLimits(channelBitrate: number, tierLimit: number): void {
    const channel = Number.isFinite(channelBitrate) && channelBitrate > 0 ? Math.floor(channelBitrate) : 0;
    const tier = Number.isFinite(tierLimit) && tierLimit > 0 ? Math.floor(tierLimit) : 0;
    if (channel === this.channelBitrate && tier === this.tierLimit) return;
    this.channelBitrate = channel;
    this.tierLimit = tier;
    this.bump(["discordLimits"]);
  }

  channelBitrateValue(): number {
    return this.channelBitrate;
  }

  setPolicy(policy: PolicyApplied | null): void {
    const same = JSON.stringify(policy) === JSON.stringify(this.policy);
    if (same) return;
    this.policy = policy;
    this.bump(["roomPolicy"]);
  }

  private policyFor(direction: "d2z" | "z2d"): PolicyApplied | null {
    const applyTo = this.text("roomPolicyApplyTo");
    if (!this.policy || applyTo === "off") return null;
    if (direction === "z2d" && applyTo !== "both") return null;
    return this.policy;
  }

  effectiveEncode(direction: "d2z" | "z2d"): EffectiveEncode {
    const policy = this.policyFor(direction);
    const key = direction === "d2z" ? "opusBitrateDiscordToZellous" : "opusBitrateZellousToDiscord";
    const configured = this.num(key);
    const overridden = (name: string): boolean => name in this.overrides || this.baseSource[name] === "env";
    let bitrate: number;
    let bitrateSource: EffectiveEncode["source"]["bitrate"];
    if (policy) { bitrate = policy.bitrateKbps * 1000; bitrateSource = "policy"; }
    else if (configured > 0) { bitrate = configured; bitrateSource = "setting"; }
    else if (this.tierLimit > 0) { bitrate = this.tierLimit; bitrateSource = "discord-limit"; }
    else { bitrate = 96000; bitrateSource = "default"; }
    return {
      bitrate: Math.min(510000, Math.max(6000, bitrate)),
      forceMono: policy ? !policy.stereo : !this.bool("opusStereo"),
      fec: policy ? policy.fec : this.bool("opusFec"),
      source: { bitrate: bitrateSource, stereo: policy ? "policy" : (overridden("opusStereo") ? "setting" : "default"), fec: policy ? "policy" : (overridden("opusFec") ? "setting" : "default") }
    };
  }

  effectiveBitrate(direction: "d2z" | "z2d"): number {
    return this.effectiveEncode(direction).bitrate;
  }

  onChange(listener: (changed: string[]) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private bump(changed: string[]): void {
    this.version += 1;
    for (const listener of this.listeners) { try { listener(changed); } catch { continue; } }
  }

  patch(body: Record<string, unknown>): { ok: boolean; errors: string[]; changed: string[] } {
    const errors: string[] = [];
    const next: Record<string, SettingValue> = {};
    const entries = Object.entries(body);
    if (entries.length === 0) errors.push("no settings given");
    for (const [key, raw] of entries) {
      const def = BY_KEY.get(key);
      if (!def) { errors.push("unknown setting " + key); continue; }
      const parsed = parseSetting(def, raw);
      if (!parsed.ok) { errors.push(parsed.error); continue; }
      next[key] = parsed.value;
    }
    if (errors.length === 0) errors.push(...crossCheck({ ...this.merged(), ...next }));
    if (errors.length > 0) { this.rejected += 1; return { ok: false, errors, changed: [] }; }
    const changed: string[] = [];
    for (const [key, value] of Object.entries(next)) {
      if (this.get(key) !== value) changed.push(key);
      if (value === this.base[key]) delete this.overrides[key];
      else this.overrides[key] = value;
    }
    if (changed.length > 0) { this.updatedAt = new Date().toISOString(); this.changes += 1; this.save(); this.bump(changed); }
    return { ok: true, errors: [], changed };
  }

  reset(keys?: string[]): { ok: boolean; errors: string[]; changed: string[] } {
    const targets = keys && keys.length > 0 ? keys : Object.keys(this.overrides);
    const errors = targets.filter((key) => !BY_KEY.has(key)).map((key) => "unknown setting " + key);
    if (errors.length > 0) { this.rejected += 1; return { ok: false, errors, changed: [] }; }
    const changed = targets.filter((key) => key in this.overrides);
    for (const key of changed) delete this.overrides[key];
    if (changed.length > 0) { this.updatedAt = new Date().toISOString(); this.changes += 1; this.save(); this.bump(changed); }
    return { ok: true, errors: [], changed };
  }

  describe(): Array<{ key: string; value: SettingValue; default: SettingValue; baseline: SettingValue; source: SettingSource; type: string; min?: number; max?: number; values?: string[]; unit: string; group: string; description: string; effective?: number }> {
    return AUDIO_SETTINGS.map((def) => {
      const source: SettingSource = def.key in this.overrides ? "runtime" : this.baseSource[def.key];
      const row: { key: string; value: SettingValue; default: SettingValue; baseline: SettingValue; source: SettingSource; type: string; min?: number; max?: number; values?: string[]; unit: string; group: string; description: string; effective?: number } = { key: def.key, value: this.get(def.key), default: def.default, baseline: this.base[def.key], source, type: def.type, min: def.min, max: def.max, values: def.values, unit: def.unit, group: def.group, description: def.description };
      if (def.key === "opusBitrateDiscordToZellous") row.effective = this.effectiveBitrate("d2z");
      if (def.key === "opusBitrateZellousToDiscord") row.effective = this.effectiveBitrate("z2d");
      return row;
    });
  }

  health(): Record<string, unknown> {
    return { version: this.version, updatedAt: this.updatedAt, persisted: this.path !== null, discordChannelBitrate: this.channelBitrate || null, discordBitrateLimit: this.tierLimit || null, effectiveBitrate: { discordToZellous: this.effectiveBitrate("d2z"), zellousToDiscord: this.effectiveBitrate("z2d") }, effective: { discordToZellous: this.effectiveEncode("d2z"), zellousToDiscord: this.effectiveEncode("z2d") }, policy: this.policy ? { ...this.policy, appliesTo: this.text("roomPolicyApplyTo") } : null, frameMs: 20, overridden: Object.keys(this.overrides), values: this.merged(), changes: this.changes, rejected: this.rejected };
  }

  samples(): MetricSample[] {
    const out: MetricSample[] = [];
    for (const def of AUDIO_SETTINGS) {
      const value = this.get(def.key);
      const numeric = typeof value === "boolean" ? (value ? 1 : 0) : (typeof value === "number" ? value : Math.max(0, (def.values ?? []).indexOf(String(value))));
      out.push({ name: "audio.setting." + def.key.replace(/([A-Z])/g, "_$1").toLowerCase(), value: numeric, kind: "gauge" });
    }
    out.push({ name: "audio.settings.overridden", value: Object.keys(this.overrides).length, kind: "gauge" });
    out.push({ name: "audio.settings.changes", value: this.changes, kind: "counter" });
    out.push({ name: "audio.settings.rejected", value: this.rejected, kind: "counter" });
    out.push({ name: "audio.opus_bitrate_effective_discord_to_zellous", value: this.effectiveBitrate("d2z"), kind: "gauge" });
    out.push({ name: "audio.opus_bitrate_effective_zellous_to_discord", value: this.effectiveBitrate("z2d"), kind: "gauge" });
    out.push({ name: "audio.discord_channel_bitrate", value: this.channelBitrate, kind: "gauge" });
    out.push({ name: "audio.discord_bitrate_limit", value: this.tierLimit, kind: "gauge" });
    for (const [label, direction] of [["discord_to_zellous", "d2z"], ["zellous_to_discord", "z2d"]] as const) {
      const effective = this.effectiveEncode(direction);
      out.push({ name: "audio.effective_stereo_" + label, value: effective.forceMono ? 0 : 1, kind: "gauge" });
      out.push({ name: "audio.effective_fec_" + label, value: effective.fec ? 1 : 0, kind: "gauge" });
      out.push({ name: "audio.effective_from_policy_" + label, value: effective.source.bitrate === "policy" ? 1 : 0, kind: "gauge" });
    }
    return out;
  }
}
