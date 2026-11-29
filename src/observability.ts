export type MetricKind = "counter" | "gauge";

export interface MetricSample {
  name: string;
  value: number;
  kind: MetricKind;
}

export function prometheusName(name: string, kind: MetricKind): string {
  const base = "zdb_" + name.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return kind === "counter" && !base.endsWith("_total") ? base + "_total" : base;
}

export function renderPrometheus(samples: MetricSample[]): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const sample of [...samples].sort((a, b) => a.name.localeCompare(b.name))) {
    const name = prometheusName(sample.name, sample.kind);
    if (seen.has(name)) continue;
    seen.add(name);
    lines.push("# TYPE " + name + " " + sample.kind, name + " " + String(Number.isFinite(sample.value) ? sample.value : 0));
  }
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}

export class Metrics {
  private readonly counters = new Map<string, number>();
  private readonly kinds = new Map<string, MetricKind>();

  increment(name: string, value = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + value);
    this.kinds.set(name, "counter");
  }

  setCounter(name: string, value: number): void {
    this.counters.set(name, value);
    this.kinds.set(name, "counter");
  }

  set(name: string, value: number): void {
    this.counters.set(name, value);
    this.kinds.set(name, "gauge");
  }

  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counters.entries());
  }

  samples(): MetricSample[] {
    return [...this.counters.entries()].map(([name, value]) => ({ name, value, kind: this.kinds.get(name) ?? "gauge" }));
  }
}
