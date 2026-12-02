import type { MetricSample } from "../observability.js";

export interface ChannelVoiceState {
  channelId: string;
  discordHumans: number;
  zellousListeners: number;
  joined: boolean;
  healthy: boolean;
}

export interface FeedbackActions {
  setStatus(channelId: string, status: string): Promise<void>;
  notify(channelId: string, text: string): Promise<void>;
  chime(kind: "join" | "leave"): void;
}

export interface FeedbackOptions {
  status: boolean;
  notices: boolean;
  chime: () => boolean;
  failureMs?: number;
  recoveryMs?: number;
  statusGapMs?: number;
  noticeGapMs?: number;
  now?: () => number;
}

export const FAILURE_NOTICE = "⚠️ The voice bridge to Zellous is having trouble here. It is retrying; you do not need to do anything.";
export const RECOVERY_NOTICE = "✅ The voice bridge to Zellous is working again.";

export function voiceStatusText(listeners: number): string {
  return "Bridged to Zellous, " + String(listeners) + (listeners === 1 ? " listener" : " listeners");
}

interface Track {
  status: string;
  statusAt: number;
  downSince: number | null;
  upSince: number | null;
  announced: boolean;
  noticedAt: number;
  humans: number | null;
}

export class VoiceFeedback {
  private readonly tracks = new Map<string, Track>();
  statusUpdates = 0;
  notices = 0;
  failures = 0;
  chimes = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly actions: FeedbackActions, private readonly options: FeedbackOptions, private readonly warn: (message: string) => void = () => undefined) {}

  private async attempt(work: () => Promise<void>): Promise<boolean> {
    try { await work(); return true; } catch (error) {
      this.failures += 1;
      if (this.failures === 1 || this.failures % 50 === 0) this.warn(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  tick(states: ChannelVoiceState[]): Promise<void> {
    this.chain = this.chain.then(() => this.step(states));
    return this.chain;
  }

  private async step(states: ChannelVoiceState[]): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const present = new Map(states.map((state) => [state.channelId, state]));
    for (const [channelId, track] of this.tracks) {
      if (present.has(channelId)) continue;
      if (track.status && await this.attempt(() => this.actions.setStatus(channelId, ""))) this.statusUpdates += 1;
      this.tracks.delete(channelId);
    }
    for (const state of states) {
      const track = this.tracks.get(state.channelId) ?? { status: "", statusAt: 0, downSince: null, upSince: null, announced: false, noticedAt: -Infinity, humans: null };
      this.tracks.set(state.channelId, track);
      if (state.joined && track.humans !== null && state.discordHumans + state.zellousListeners !== track.humans && this.options.chime()) {
        this.actions.chime(state.discordHumans + state.zellousListeners > track.humans ? "join" : "leave");
        this.chimes += 1;
      }
      track.humans = state.joined ? state.discordHumans + state.zellousListeners : null;
      await this.status(state, track, now);
      await this.health(state, track, now);
    }
  }

  private async status(state: ChannelVoiceState, track: Track, now: number): Promise<void> {
    if (!this.options.status) return;
    const wanted = state.joined ? voiceStatusText(state.zellousListeners) : "";
    if (wanted === track.status || now - track.statusAt < (this.options.statusGapMs ?? 15000)) return;
    track.statusAt = now;
    if (await this.attempt(() => this.actions.setStatus(state.channelId, wanted))) { track.status = wanted; this.statusUpdates += 1; }
  }

  private async health(state: ChannelVoiceState, track: Track, now: number): Promise<void> {
    if (!this.options.notices) return;
    if (!state.healthy) {
      track.upSince = null;
      track.downSince ??= now;
      if (track.announced || state.discordHumans === 0 || now - track.downSince < (this.options.failureMs ?? 15000) || now - track.noticedAt < (this.options.noticeGapMs ?? 300000)) return;
      track.noticedAt = now;
      if (await this.attempt(() => this.actions.notify(state.channelId, FAILURE_NOTICE))) { track.announced = true; this.notices += 1; }
      return;
    }
    track.downSince = null;
    track.upSince ??= now;
    if (!track.announced || now - track.upSince < (this.options.recoveryMs ?? 5000)) return;
    track.announced = false;
    if (await this.attempt(() => this.actions.notify(state.channelId, RECOVERY_NOTICE))) this.notices += 1;
  }

  async close(): Promise<void> {
    await this.tick([]);
  }

  samples(): MetricSample[] {
    return [
      { name: "voice.feedback.status_updates", value: this.statusUpdates, kind: "counter" },
      { name: "voice.feedback.notices", value: this.notices, kind: "counter" },
      { name: "voice.feedback.failures", value: this.failures, kind: "counter" },
      { name: "voice.feedback.chimes", value: this.chimes, kind: "counter" }
    ];
  }
}

export function chimePcm(kind: "join" | "leave"): Buffer {
  const notes = kind === "join" ? [660, 880] : [880, 660];
  const perNote = 4320;
  const out = Buffer.alloc(notes.length * perNote * 4);
  notes.forEach((hz, note) => {
    for (let index = 0; index < perNote; index += 1) {
      const fade = Math.min(1, index / 480, (perNote - index) / 960);
      const value = Math.round(2600 * fade * Math.sin((2 * Math.PI * hz * index) / 48000));
      out.writeInt16LE(value, (note * perNote + index) * 4);
      out.writeInt16LE(value, (note * perNote + index) * 4 + 2);
    }
  });
  return out;
}
