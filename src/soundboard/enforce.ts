import type { Event, Filter } from "nostr-tools";
import { canPlayClip, dTagOf, KIND_APP_DATA, tagValue, verifiedSignature, type RolesView } from "../radio/schema.js";
import type { SoundboardBoard } from "./board.js";

export const PLAY_COOLDOWN_MS = 2500;
export const ROOM_WINDOW_MS = 10000;
export const ROOM_MAX_PLAYS = 6;
export const COOLDOWN_TOLERANCE_MS = 1000;
export const STALE_PLAY_MS = 6000;
export const SILENCE_MARGIN_MS = 1500;
export const UNKNOWN_CLIP_MS = 15000;
export const BUILTIN_IDS = ["airhorn", "rimshot", "applause", "crickets", "trombone", "boom"];

export type RateVerdict = { ok: true } | { ok: false; reason: "cooldown" | "busy"; waitMs: number };

export interface LimiterRules {
  cooldownMs: number;
  windowMs: number;
  maxPlays: number;
}

export const SCHEMA_RULES: LimiterRules = { cooldownMs: PLAY_COOLDOWN_MS, windowMs: ROOM_WINDOW_MS, maxPlays: ROOM_MAX_PLAYS };

export class PlayLimiter {
  private readonly last = new Map<string, number>();
  private admitted: number[] = [];

  constructor(private readonly rules: LimiterRules = SCHEMA_RULES) {}

  check(sender: string, at: number, tolerance: number): RateVerdict {
    this.admitted = this.admitted.filter((time) => at - time < this.rules.windowMs);
    const previous = this.last.get(sender);
    if (previous !== undefined && at - previous < this.rules.cooldownMs - tolerance) return { ok: false, reason: "cooldown", waitMs: Math.max(0, this.rules.cooldownMs - (at - previous)) };
    if (this.admitted.length >= this.rules.maxPlays) return { ok: false, reason: "busy", waitMs: Math.max(0, this.rules.windowMs - (at - this.admitted[0])) };
    return { ok: true };
  }

  admit(sender: string, at: number): void {
    this.last.set(sender, at);
    this.admitted.push(at);
  }
}

export interface EnforcePool {
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): unknown;
  unsubscribe?(id: string): unknown;
}

export interface EnforceLog {
  info(message: string, detail?: Record<string, unknown>): void;
}

export interface PlayDecision {
  admitted: boolean;
  reason: string;
  silenceMs: number;
}

export class SoundEnforcer {
  private readonly limiters = new Map<string, PlayLimiter>();
  private readonly seen = new Set<string>();
  private subscribed = "";
  private timer: NodeJS.Timeout | null = null;
  admitted = 0;
  refusedRate = 0;
  refusedRules = 0;
  silences = 0;
  stale = 0;

  constructor(
    private readonly pool: EnforcePool,
    private readonly serverId: string,
    private readonly rooms: () => Map<string, string>,
    private readonly board: SoundboardBoard,
    private readonly roles: RolesView,
    private readonly silence: (pubkey: string, ms: number) => void,
    private readonly log: EnforceLog,
    private readonly selfPubkey: string = "",
    private readonly now: () => number = Date.now
  ) {}

  start(): void {
    this.attach();
    this.timer = setInterval(() => this.attach(), 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private attach(): void {
    const ids = [...this.rooms().keys()].sort();
    const key = ids.join(",");
    if (ids.length === 0 || key === this.subscribed) return;
    this.subscribed = key;
    this.pool.unsubscribe?.("zdb-sound-" + this.serverId);
    this.pool.subscribe("zdb-sound-" + this.serverId, [{ kinds: [KIND_APP_DATA], "#d": ids.map((id) => "zellous-sound:" + id), since: Math.floor(this.now() / 1000) - 30 }], (event) => { this.observe(event); });
  }

  observe(event: Event): PlayDecision | null {
    const d = dTagOf(event);
    if (event.kind !== KIND_APP_DATA || !d?.startsWith("zellous-sound:")) return null;
    const roomId = d.slice("zellous-sound:".length);
    if (!this.rooms().has(roomId)) return null;
    if (tagValue(event, "s") !== this.serverId) return null;
    if (event.pubkey === this.selfPubkey) return null;
    if (this.seen.has(event.id)) return null;
    const at = event.created_at * 1000;
    if (this.now() - at > STALE_PLAY_MS) { this.stale += 1; return null; }
    if (!verifiedSignature(event)) return null;
    this.seen.add(event.id);
    if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value as string);
    const decision = this.decide(roomId, event, at);
    if (decision.admitted) this.admitted += 1;
    else {
      if (decision.reason === "cooldown" || decision.reason === "busy") this.refusedRate += 1; else this.refusedRules += 1;
      this.silences += 1;
      this.silence(event.pubkey, decision.silenceMs);
      this.log.info("sound play refused, sender silenced", { reason: decision.reason, sender: event.pubkey.slice(0, 8), silenceMs: decision.silenceMs });
    }
    return decision;
  }

  private decide(roomId: string, event: Event, at: number): PlayDecision {
    let content: { v?: unknown; id?: unknown; author?: unknown; sha?: unknown };
    try { content = JSON.parse(event.content) as typeof content; } catch { return { admitted: false, reason: "malformed", silenceMs: UNKNOWN_CLIP_MS + SILENCE_MARGIN_MS }; }
    if (content.v !== 1 || typeof content.id !== "string" || typeof content.author !== "string" || typeof content.sha !== "string") return { admitted: false, reason: "legacy", silenceMs: UNKNOWN_CLIP_MS + SILENCE_MARGIN_MS };
    const refuse = (reason: string, durMs: number): PlayDecision => ({ admitted: false, reason, silenceMs: durMs + SILENCE_MARGIN_MS });
    let allowRule: "all" | "mods" | "admins" | string[] = "all";
    let durMs = UNKNOWN_CLIP_MS;
    const key = content.author + ":" + content.id;
    if (content.author === "builtin") {
      if (!BUILTIN_IDS.includes(content.id)) return refuse("missing", durMs);
    } else {
      const clip = this.board.lookup(content.author, content.id);
      if (!clip) return refuse("missing", durMs);
      durMs = clip.durMs;
      if (clip.sha256 !== content.sha) return refuse("sha", durMs);
      allowRule = clip.allow;
    }
    if (this.board.hidden().has(key)) return refuse("hidden", durMs);
    if (this.board.isMuted(event.pubkey)) return refuse("muted", durMs);
    const author = content.author === "builtin" ? event.pubkey : content.author;
    if (!canPlayClip({ allow: allowRule, author }, { kind: "zellous", pubkey: event.pubkey }, this.roles)) return refuse("not allowed", durMs);
    const limiter = this.limiters.get(roomId) ?? new PlayLimiter();
    this.limiters.set(roomId, limiter);
    const verdict = limiter.check(event.pubkey, at, COOLDOWN_TOLERANCE_MS);
    if (!verdict.ok) return refuse(verdict.reason, durMs);
    limiter.admit(event.pubkey, at);
    return { admitted: true, reason: "ok", silenceMs: 0 };
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "sound.plays_admitted", value: this.admitted, kind: "counter" },
      { name: "sound.plays_refused_rate", value: this.refusedRate, kind: "counter" },
      { name: "sound.plays_refused_rules", value: this.refusedRules, kind: "counter" },
      { name: "sound.senders_silenced", value: this.silences, kind: "counter" },
      { name: "sound.plays_stale", value: this.stale, kind: "counter" }
    ];
  }
}
