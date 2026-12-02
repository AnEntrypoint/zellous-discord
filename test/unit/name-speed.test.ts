import assert from "node:assert/strict";
import test from "node:test";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { friendlyGuestName, ZellousNames, type NamePool } from "../../src/live/names.js";

const pubkey = getPublicKey(generateSecretKey());
const serverId = "a".repeat(64) + ":discord-1";

function partialPool(answering: number) {
  let subscriptions = 0;
  const pool: NamePool = {
    relays: new Map([1, 2, 3, 4].map((n) => ["r" + String(n), { ws: { readyState: 1 } }])),
    subscribe: (id, _, __, onEose) => { subscriptions += 1; queueMicrotask(() => { for (let n = 1; n <= answering; n += 1) onEose?.("r" + String(n)); }); return id; },
    unsubscribe: () => undefined
  };
  return { pool, count: () => subscriptions };
}

test("a nameless sender is not held for the slowest relay once most have answered", async () => {
  const names = new ZellousNames(partialPool(3).pool, serverId, { waitMs: 5000, quorumGraceMs: 20, retryDelayMs: 10, direct: async () => [] });
  const started = Date.now();
  assert.equal(await names.resolve(pubkey), friendlyGuestName(pubkey));
  assert.ok(Date.now() - started < 1000);
});

test("a sender already found nameless waits only briefly the next time", async () => {
  let at = 1000;
  let slow = false;
  const names = new ZellousNames(partialPool(4).pool, serverId, { retryDelayMs: 5, repeatWaitMs: 30, missRefreshMs: 10, now: () => at, direct: async () => { if (slow) await new Promise((resolve) => setTimeout(resolve, 1500)); return []; } });
  await names.resolve(pubkey);
  slow = true;
  at += 1000;
  const started = Date.now();
  assert.equal(await names.resolve(pubkey), friendlyGuestName(pubkey));
  assert.ok(Date.now() - started < 800);
});
