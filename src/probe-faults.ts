import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { createInterface } from "node:readline";
import type { Client } from "discord.js";
import type { WirePool } from "./wireweave-types.js";

interface ShardLike {
  connection?: { terminate?: () => void } | null;
}

interface WsManagerLike {
  strategy?: { shards?: Map<number, ShardLike> };
  destroy?: (options: { code: number; reason: string }) => Promise<void>;
}

function manager(client: Client): WsManagerLike | undefined {
  return (client.ws as unknown as { _ws?: WsManagerLike })._ws;
}

export function flapGateway(client: Client, ms: number): void {
  const timer = setInterval(() => {
    for (const shard of manager(client)?.strategy?.shards?.values() ?? []) shard.connection?.terminate?.();
  }, 300);
  setTimeout(() => clearInterval(timer), ms).unref();
}

export async function killGateway(client: Client): Promise<void> {
  await manager(client)?.destroy?.({ code: 1000, reason: "chaos" });
}

export function startChaosControl(handlers: { flapGateway: (ms: number) => void; killGateway: () => Promise<void> }): void {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const [command, argument] = line.trim().split(/\s+/);
    if (command === "flap-gateway") handlers.flapGateway(Number(argument ?? 3000));
    if (command === "kill-gateway") void handlers.killGateway();
  });
}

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
