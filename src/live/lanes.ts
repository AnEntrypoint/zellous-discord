export class InboundLanes {
  private readonly live = new Map<string, Promise<void>>();
  private backlog: Promise<void> = Promise.resolve();
  private waiting = 0;
  private handled = 0;
  private openedAt = 0;

  constructor(private readonly since: number, private readonly failed: (error: unknown) => void, private readonly drained: (count: number, ms: number) => void = () => undefined, private readonly now: () => number = Date.now) {}

  push(createdAt: number, task: () => Promise<void>, channel = ""): void {
    if (createdAt >= this.since) {
      this.live.set(channel, (this.live.get(channel) ?? Promise.resolve()).then(task).catch(this.failed));
      return;
    }
    if (this.waiting === 0) { this.openedAt = this.now(); this.handled = 0; }
    this.waiting += 1;
    this.backlog = this.backlog.then(task).catch(this.failed).then(() => {
      this.waiting -= 1;
      this.handled += 1;
      if (this.waiting === 0) this.drained(this.handled, this.now() - this.openedAt);
    });
  }

  async idle(): Promise<void> {
    await Promise.all([...this.live.values(), this.backlog]);
  }
}
