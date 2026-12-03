export const BEAT_TICK_MS = 5000;
export const ALONE_BEAT_MS = 10000;

export interface PacedVoice {
  heartbeat: ReturnType<typeof setInterval> | null;
  participants?: Map<string, unknown>;
  actor?: { getSnapshot(): { matches(state: string): boolean } } | null;
  _publishPresence(action: string): Promise<unknown>;
  _startHeartbeat(): void;
  _stopHeartbeat(): void;
  addEventListener(name: string, listener: () => void): void;
}

export function someoneElse(voice: Pick<PacedVoice, "participants">): boolean {
  return [...(voice.participants?.keys() ?? [])].some((id) => id !== "local");
}

export class PresencePace {
  private lastBeatAt = 0;
  private accompanied = false;
  beats = 0;
  skipped = 0;

  constructor(private readonly voice: PacedVoice, private readonly now: () => number = () => Date.now()) {
    voice._startHeartbeat = () => {
      voice._stopHeartbeat();
      this.lastBeatAt = this.now();
      voice.heartbeat = setInterval(() => this.tick(), BEAT_TICK_MS);
    };
    voice.addEventListener("participants", () => this.changed());
  }

  private connected(): boolean {
    return this.voice.actor?.getSnapshot().matches("connected") === true;
  }

  private beat(): void {
    this.lastBeatAt = this.now();
    this.beats += 1;
    this.voice._publishPresence("heartbeat").catch(() => undefined);
  }

  tick(): void {
    if (!this.connected()) return;
    if (!someoneElse(this.voice) && this.now() - this.lastBeatAt < ALONE_BEAT_MS - BEAT_TICK_MS / 2) { this.skipped += 1; return; }
    this.beat();
  }

  changed(): void {
    const accompanied = someoneElse(this.voice);
    if (accompanied && !this.accompanied && this.connected()) this.beat();
    this.accompanied = accompanied;
  }
}
