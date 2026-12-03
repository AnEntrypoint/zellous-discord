export const SPEAKING_HANG_MS = 700;

export class SpeakingDetector {
  private readonly last = new Map<string, number>();
  private readonly on = new Set<string>();

  constructor(private readonly emit: (userId: string, speaking: boolean) => void, private readonly hangMs: number = SPEAKING_HANG_MS, private readonly now: () => number = Date.now) {}

  packet(userId: string, bytes: number): void {
    if (bytes <= 3) return;
    this.last.set(userId, this.now());
    if (!this.on.has(userId)) { this.on.add(userId); this.emit(userId, true); }
  }

  sweep(): void {
    const now = this.now();
    for (const userId of [...this.on]) {
      if (now - (this.last.get(userId) ?? 0) < this.hangMs) continue;
      this.on.delete(userId);
      this.emit(userId, false);
    }
  }

  forget(userId: string): void {
    this.last.delete(userId);
    if (this.on.delete(userId)) this.emit(userId, false);
  }

  active(): string[] {
    return [...this.on];
  }
}
