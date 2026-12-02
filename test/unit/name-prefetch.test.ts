import assert from "node:assert/strict";
import test from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event } from "nostr-tools";
import { friendlyGuestName, sightedAuthor, watchAuthors, ZellousNames, type NamePool } from "../../src/live/names.js";

const serverId = "a".repeat(64) + ":discord-1";
const key = generateSecretKey();
const pubkey = getPublicKey(key);
const profile = finalizeEvent({ kind: 0, created_at: 5, tags: [], content: JSON.stringify({ name: "Quick" }) }, key);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const relays = () => new Map([1, 2, 3, 4].map((n) => ["r" + String(n), { ws: { readyState: 1 } }]));

test("a found name is not held for a relay that never answers", async () => {
  const pool: NamePool = { relays: relays(), subscribe: (_, __, onEvent) => { queueMicrotask(() => onEvent(profile)); return null; } };
  const names = new ZellousNames(pool, serverId, { nameGraceMs: 20 });
  const started = Date.now();
  assert.equal(await names.resolve(pubkey), "Quick");
  assert.ok(Date.now() - started < 600);
  names.close();
});

test("a first message is held no longer than the first wait when both lookups are slow", async () => {
  const pool: NamePool = { relays: relays(), subscribe: () => null };
  const names = new ZellousNames(pool, serverId, { firstWaitMs: 120, waitMs: 3000, retryDelayMs: 20, direct: () => new Promise((done) => setTimeout(() => done([]), 1500).unref()) });
  const started = Date.now();
  assert.equal(await names.resolve(pubkey), friendlyGuestName(pubkey));
  assert.ok(Date.now() - started < 600);
  names.close();
});

test("the second lookup starts while the first is still waiting", async () => {
  const pool: NamePool = { relays: relays(), subscribe: () => null };
  const names = new ZellousNames(pool, serverId, { waitMs: 5000, retryDelayMs: 20, nameGraceMs: 20, direct: async (_, onEvent) => { onEvent?.(profile); return [profile]; } });
  const started = Date.now();
  assert.equal(await names.resolve(pubkey), "Quick");
  assert.ok(Date.now() - started < 600);
  names.close();
});

test("a sender seen once is looked up ahead of their message, a few at a time", async () => {
  let open = 0;
  let most = 0;
  const answered: Array<() => void> = [];
  const pool: NamePool = { relays: relays(), subscribe: (_, __, ___, onEose) => { open += 1; most = Math.max(most, open); answered.push(() => { open -= 1; for (const n of [1, 2, 3, 4]) onEose?.("r" + String(n)); }); return null; } };
  const names = new ZellousNames(pool, serverId, { retryDelayMs: 5000, maxPrefetch: 3 });
  const keys = Array.from({ length: 10 }, () => getPublicKey(generateSecretKey()));
  for (const item of [...keys, ...keys]) names.prefetch(item);
  while (answered.length > 0) { answered.shift()!(); await wait(5); }
  assert.equal(most, 3);
  const started = Date.now();
  assert.equal(await names.resolve(keys[0]!), friendlyGuestName(keys[0]!));
  assert.ok(Date.now() - started < 100);
  names.close();
});

test("authors are sighted in chat, reactions, typing and voice presence, never from the bridge's own copies", () => {
  const event = (kind: number, tags: string[][] = []) => ({ kind, tags, pubkey } as unknown as Event);
  for (const kind of [42, 7, 5, 11, 1111, 20042]) assert.equal(sightedAuthor(event(kind)), pubkey);
  assert.equal(sightedAuthor(event(30078, [["d", "zellous-voice:room"]])), pubkey);
  assert.equal(sightedAuthor(event(30078, [["d", "zellous-roles:x"]])), null);
  assert.equal(sightedAuthor(event(42, [["t", "zdb-bridge"]])), null);
  const seen: string[] = [];
  const received: Event[] = [];
  const pool = watchAuthors<NamePool>({ subscribe: (_, __, onEvent) => { onEvent(event(42)); return null; } }, (item) => seen.push(item));
  pool.subscribe("x", [], (item) => received.push(item));
  assert.deepEqual([seen.length, received.length], [1, 1]);
});

test("a lookup asks for a few versions only, so a relay holding thousands cannot flood the bridge", async () => {
  const asked: Array<{ limit?: number }> = [];
  const pool: NamePool = { relays: relays(), subscribe: (_, filters, onEvent) => { asked.push(...filters); queueMicrotask(() => onEvent(profile)); return null; } };
  const names = new ZellousNames(pool, serverId, { nameGraceMs: 10 });
  await names.resolve(pubkey);
  assert.ok(asked.length === 2 && asked.every((filter) => filter.limit !== undefined && filter.limit <= 5));
  names.close();
});
