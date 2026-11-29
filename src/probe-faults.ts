import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import type { WirePool } from "./wireweave-types.js";

export const BURST_DISTINCT = 60;
export const BURST_SAME_KEY = 20;
export const BURST_EPHEMERAL = 10;

export function injectPublishBurst(pool: WirePool): { distinct: number; sameKey: number; ephemeral: number } {
  const key = generateSecretKey();
  const now = Math.floor(Date.now() / 1000);
  for (let index = 0; index < BURST_DISTINCT; index += 1) pool.publish(finalizeEvent({ kind: 30078, created_at: now, tags: [["d", "zdb-burst-" + String(index)]], content: "{}" }, key));
  for (let index = 0; index < BURST_SAME_KEY; index += 1) pool.publish(finalizeEvent({ kind: 30078, created_at: now + index, tags: [["d", "zdb-burst-same"]], content: String(index) }, key));
  for (let index = 0; index < BURST_EPHEMERAL; index += 1) pool.publish(finalizeEvent({ kind: 20042, created_at: now, tags: [["e", "ab".repeat(32)]], content: String(index) }, key));
  return { distinct: BURST_DISTINCT, sameKey: BURST_SAME_KEY, ephemeral: BURST_EPHEMERAL };
}
