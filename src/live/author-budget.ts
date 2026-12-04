export interface BudgetOptions {
  authorBurst: number;
  authorPerMinute: number;
  totalBurst: number;
  totalPerMinute: number;
}

export type BudgetVerdict = "carried" | "author-over" | "direction-over";

interface Bucket {
  tokens: number;
  at: number;
}

const REMEMBERED = 5000;
const NOTICE_EVERY_MS = 60000;

function bounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > REMEMBERED) map.delete(map.keys().next().value as string);
}

export class AuthorBudget {
  private readonly authors = new Map<string, Bucket>();
  private readonly decided = new Map<string, BudgetVerdict>();
  private readonly noticed = new Map<string, number>();
  private total: Bucket;
  refusedByAuthor = 0;
  refusedByDirection = 0;

  constructor(private readonly options: BudgetOptions, private readonly now: () => number = Date.now) {
    this.total = { tokens: options.totalBurst, at: now() };
  }

  take(author: string, eventId: string): BudgetVerdict {
    const before = this.decided.get(eventId);
    if (before) return before;
    const own = this.refill(this.authors.get(author) ?? { tokens: this.options.authorBurst, at: this.now() }, this.options.authorBurst, this.options.authorPerMinute);
    this.total = this.refill(this.total, this.options.totalBurst, this.options.totalPerMinute);
    const verdict: BudgetVerdict = own.tokens < 1 ? "author-over" : this.total.tokens < 1 ? "direction-over" : "carried";
    if (verdict === "carried") { own.tokens -= 1; this.total.tokens -= 1; }
    else if (verdict === "author-over") this.refusedByAuthor += 1;
    else this.refusedByDirection += 1;
    bounded(this.authors, author, own);
    bounded(this.decided, eventId, verdict);
    return verdict;
  }

  tell(author: string): boolean {
    const last = this.noticed.get(author);
    if (last !== undefined && this.now() - last < NOTICE_EVERY_MS) return false;
    bounded(this.noticed, author, this.now());
    return true;
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "bridge.zellous_over_author_budget", value: this.refusedByAuthor, kind: "counter" },
      { name: "bridge.zellous_over_direction_budget", value: this.refusedByDirection, kind: "counter" }
    ];
  }

  private refill(bucket: Bucket, burst: number, perMinute: number): Bucket {
    const now = this.now();
    return { tokens: Math.min(burst, bucket.tokens + Math.max(0, now - bucket.at) * (perMinute / 60000)), at: now };
  }
}
