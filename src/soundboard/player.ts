export interface ClipSink {
  push(sourceId: string, pcm: Buffer): boolean;
  drop(sourceId: string): void;
}

const FRAME_BYTES = 3840;
const FRAME_MS = 20;

export class ClipPlayer {
  private active: { id: string; timer: NodeJS.Timeout; done: () => void } | null = null;
  private sequence = 0;
  played = 0;

  constructor(private readonly sink: ClipSink, private readonly prefix: string = "sb") {}

  busy(): boolean {
    return this.active !== null;
  }

  play(pcm: Buffer): Promise<void> | null {
    if (this.active) return null;
    const id = this.prefix + "-" + (this.sequence += 1);
    let offset = 0;
    return new Promise((resolve) => {
      const finish = () => {
        if (!this.active) return;
        clearInterval(this.active.timer);
        this.active = null;
        this.sink.drop(id);
        resolve();
      };
      const timer = setInterval(() => {
        if (offset >= pcm.length) { setTimeout(finish, FRAME_MS * 3).unref(); clearInterval(timer); return; }
        this.sink.push(id, pcm.subarray(offset, offset + FRAME_BYTES));
        offset += FRAME_BYTES;
      }, FRAME_MS);
      this.active = { id, timer, done: finish };
      this.played += 1;
    });
  }

  stop(): void {
    this.active?.done();
  }
}
