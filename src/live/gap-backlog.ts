export const BACKLOG_BATCH = 20;
export const BACKLOG_PAUSE_MS = 60000;
export const BACKLOG_CAP = 5000;
export const BACKLOG_TRIES = 5;

export interface BacklogItem {
  place: string;
  id: string;
  tries: number;
}

export interface BacklogPorts {
  gone(place: string, messageId: string): Promise<boolean>;
  remove(place: string, messageId: string): Promise<void>;
  failed(place: string, message: string): void;
}

export class DeletionBacklog {
  private readonly items: BacklogItem[] = [];
  private ports: BacklogPorts | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  removed = 0;
  abandoned = 0;

  constructor(private readonly pauseMs: number = BACKLOG_PAUSE_MS) {}

  add(ports: BacklogPorts, place: string, id: string): void {
    this.ports = ports;
    if (this.items.some((item) => item.id === id)) return;
    if (this.items.length >= BACKLOG_CAP) { this.abandoned += 1; return; }
    this.items.push({ place, id, tries: 0 });
    this.schedule();
  }

  left(): number {
    return this.items.length;
  }

  private schedule(): void {
    if (this.timer || this.items.length === 0) return;
    this.timer = setTimeout(() => { this.timer = null; void this.drain(); }, this.pauseMs);
    this.timer.unref?.();
  }

  async drain(): Promise<void> {
    if (this.running || !this.ports) return;
    this.running = true;
    try {
      for (const item of this.items.splice(0, BACKLOG_BATCH)) {
        try {
          if (!await this.ports.gone(item.place, item.id)) continue;
          await this.ports.remove(item.place, item.id);
          this.removed += 1;
        } catch (error) {
          this.ports.failed(item.place, error instanceof Error ? error.message : String(error));
          if (item.tries + 1 >= BACKLOG_TRIES) this.abandoned += 1;
          else this.items.push({ ...item, tries: item.tries + 1 });
        }
      }
    } finally {
      this.running = false;
      this.schedule();
    }
  }

  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.items.length = 0;
  }
}
