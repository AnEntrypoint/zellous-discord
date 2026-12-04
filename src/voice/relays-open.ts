export const RELAYS_GRACE_MS = 1500;
export const RELAYS_CAP_MS = 5000;
const TICK_MS = 50;

export interface OpenablePool {
  relays?: Map<string, unknown>;
}

export function openRelays(pool: OpenablePool): { open: number; total: number } {
  const all = [...(pool.relays?.values() ?? [])] as Array<{ ws?: { readyState?: number } | null }>;
  return { open: all.filter((relay) => relay.ws?.readyState === 1).length, total: all.length };
}

export async function whenRelaysOpen(pool: OpenablePool, enough: number, graceMs = RELAYS_GRACE_MS, capMs = RELAYS_CAP_MS): Promise<number> {
  const began = Date.now();
  for (;;) {
    const { open, total } = openRelays(pool);
    const waited = Date.now() - began;
    if (open >= total || (open >= Math.min(enough, total) && waited >= graceMs) || waited >= capMs) return open;
    await new Promise((resolve) => setTimeout(resolve, TICK_MS));
  }
}
