import test from "node:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event, Filter } from "nostr-tools";
import { friendlyGuestName, cleanName, pickName, ZellousNames, type NamePool } from "../../src/live/names.js";
import { dtag } from "../../src/nostr.js";

const key = generateSecretKey();
const pubkey = getPublicKey(key);
const serverId = "a".repeat(64) + ":discord-1";
const nickD = dtag("nick", serverId);

function fakePool(events: Event[], eose = true) {
  const subs: Array<{ id: string; filters: Filter[] }> = [];
  const pool: NamePool = {
    relays: new Map([["r1", { ws: { readyState: 1 } }]]),
    subscribe: (id, filters, onEvent, onEose) => {
      subs.push({ id, filters });
      queueMicrotask(() => { for (const event of events) onEvent(event); if (eose) onEose?.("r1"); });
      return id;
    },
    unsubscribe: () => undefined
  };
  return { pool, subs };
}

const meta = (name: string, display: string, at: number) => finalizeEvent({ kind: 0, created_at: at, tags: [], content: JSON.stringify({ name, display_name: display }) }, key);
const nick = (value: string, at: number) => finalizeEvent({ kind: 30078, created_at: at, tags: [["d", nickD]], content: JSON.stringify({ nick: value }) }, key);

test("the server nickname wins over the profile name, which wins over the display name", async () => {
  const { pool } = fakePool([meta("profileName", "Display", 10), nick("ServerNick", 20)]);
  assert.equal(await new ZellousNames(pool, serverId).resolve(pubkey), "ServerNick");
  const second = fakePool([meta("profileName", "Display", 10)]);
  assert.equal(await new ZellousNames(second.pool, serverId).resolve(pubkey), "profileName");
  const third = fakePool([meta("", "Display", 10)]);
  assert.equal(await new ZellousNames(third.pool, serverId).resolve(pubkey), "Display");
  assert.equal(pickName("", "", "d"), "d");
  assert.equal(pickName("", "", "", "handle"), "handle");
  const handleOnly = fakePool([finalizeEvent({ kind: 0, created_at: 4, tags: [], content: JSON.stringify({ username: "just_handle" }) }, key)]);
  assert.equal(await new ZellousNames(handleOnly.pool, serverId).resolve(pubkey), "just_handle");
  const fullProfile = fakePool([finalizeEvent({ kind: 0, created_at: 4, tags: [], content: JSON.stringify({ name: "Shown", display_name: "Shown", username: "handle" }) }, key)]);
  assert.equal(await new ZellousNames(fullProfile.pool, serverId).resolve(pubkey), "Shown");
});

test("an unnamed or silent author falls back to the npub form and a missing EOSE ends at the wait", async () => {
  const none = fakePool([]);
  assert.equal(await new ZellousNames(none.pool, serverId, { retryDelayMs: 5 }).resolve(pubkey), friendlyGuestName(pubkey));
  assert.match(friendlyGuestName(pubkey), /^Zellous guest \w{4}$/);
  const silent = fakePool([], false);
  const started = Date.now();
  assert.equal(await new ZellousNames(silent.pool, serverId, { waitMs: 80, retryDelayMs: 5 }).resolve(pubkey), friendlyGuestName(pubkey));
  assert.ok(Date.now() - started < 1000);
});

test("events from other keys, forged signatures, other servers and stale versions are ignored; newer wins", async () => {
  const other = generateSecretKey();
  const foreign = finalizeEvent({ kind: 0, created_at: 50, tags: [], content: JSON.stringify({ name: "Impostor" }) }, other);
  const forged = meta("Forged", "", 60);
  forged.content = JSON.stringify({ name: "Tampered" });
  const wrongServer = finalizeEvent({ kind: 30078, created_at: 70, tags: [["d", dtag("nick", "b".repeat(64) + ":x")]], content: JSON.stringify({ nick: "Elsewhere" }) }, key);
  const { pool } = fakePool([foreign, forged, wrongServer, meta("Old", "", 5), meta("New", "", 9)]);
  assert.equal(await new ZellousNames(pool, serverId).resolve(pubkey), "New");
});

test("names are cleaned of control characters, brackets and length, and results are cached", async () => {
  assert.equal(cleanName("a\u0007b [x]\u202e"), "a b (x)");
  assert.equal(cleanName("x".repeat(200)).length, 64);
  assert.equal(cleanName(5), "");
  const { pool, subs } = fakePool([nick("Cached", 3)]);
  const names = new ZellousNames(pool, serverId);
  assert.equal(await names.resolve(pubkey), "Cached");
  assert.equal(await names.resolve(pubkey), "Cached");
  assert.equal(subs.length, 1);
  assert.equal(names.peek(pubkey), "Cached");
});

test("the subscription is released once the lookup settles so relay request slots are freed", async () => {
  const released: string[] = [];
  const opened: string[] = [];
  const pool: NamePool = { relays: new Map([["r1", { ws: { readyState: 1 } }]]), subscribe: (id, _f, onEvent, onEose) => { opened.push(id); queueMicrotask(() => { onEvent(nick("Freed", 3)); onEose?.("r1"); }); return id; }, unsubscribe: (id) => { released.push(id); } };
  const names = new ZellousNames(pool, serverId);
  assert.equal(await names.resolve(pubkey), "Freed");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(released, opened);
});

test("the picture comes from the nick avatar first, then the kind 0 picture, https only", async () => {
  const withBoth = fakePool([finalizeEvent({ kind: 0, created_at: 4, tags: [], content: JSON.stringify({ name: "P", picture: "https://cdn.example/profile.png" }) }, key), finalizeEvent({ kind: 30078, created_at: 5, tags: [["d", nickD]], content: JSON.stringify({ nick: "N", avatar: "https://cdn.example/nick.png" }) }, key)]);
  assert.deepEqual(await new ZellousNames(withBoth.pool, serverId).resolveProfile(pubkey), { name: "N", avatar: "https://cdn.example/nick.png" });
  const profileOnly = fakePool([finalizeEvent({ kind: 0, created_at: 4, tags: [], content: JSON.stringify({ name: "P", picture: "https://cdn.example/profile.png" }) }, key)]);
  assert.deepEqual(await new ZellousNames(profileOnly.pool, serverId).resolveProfile(pubkey), { name: "P", avatar: "https://cdn.example/profile.png" });
  const insecure = fakePool([finalizeEvent({ kind: 0, created_at: 4, tags: [], content: JSON.stringify({ name: "P", picture: "http://cdn.example/p.png" }) }, key)]);
  assert.deepEqual(await new ZellousNames(insecure.pool, serverId).resolveProfile(pubkey), { name: "P", avatar: "" });
});

test("a changed nickname shows after the refresh interval", async () => {
  let clock = 1000;
  const first = fakePool([nick("Before", 3)]);
  const names = new ZellousNames(first.pool, serverId, { refreshMs: 500, now: () => clock });
  assert.equal(await names.resolve(pubkey), "Before");
  const events = [nick("Before", 3), nick("After", 9)];
  const next: NamePool = { relays: first.pool.relays, subscribe: (id, _f, onEvent, onEose) => { queueMicrotask(() => { for (const event of events) onEvent(event); onEose?.("r1"); }); return id; }, unsubscribe: () => undefined };
  (names as unknown as { pool: NamePool }).pool = next;
  clock += 600;
  assert.equal(await names.resolve(pubkey), "After");
});

test("a cold profile the shared pool misses is found by the second lookup and never posts under the pubkey tail", async () => {
  const { pool } = fakePool([], false);
  const outcomes: string[] = [];
  const asked: Filter[][] = [];
  const names = new ZellousNames(pool, serverId, { waitMs: 30, retryDelayMs: 40, report: (outcome) => { outcomes.push(outcome); }, direct: async (filters) => { asked.push(filters); return [meta("sloppy", "", 5)]; } });
  const started = Date.now();
  const [first, second] = await Promise.all([names.resolve(pubkey), names.resolve(pubkey)]);
  assert.deepEqual([first, second], ["sloppy", "sloppy"]);
  assert.notEqual(first, friendlyGuestName(pubkey));
  assert.ok(Date.now() - started >= 65);
  assert.equal(asked.length, 1);
  assert.deepEqual(outcomes, ["recovered"]);
});

test("the fallback appears only after the second lookup, and a name once known survives a restart with silent relays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zdb-names-"));
  try {
    const memoryPath = join(dir, "zellous-names.json");
    let asked = 0;
    const empty = new ZellousNames(fakePool([]).pool, serverId, { retryDelayMs: 5, memoryPath, direct: async () => { asked += 1; return []; } });
    assert.equal(await empty.resolve(pubkey), friendlyGuestName(pubkey));
    assert.equal(asked, 1);
    assert.equal(await new ZellousNames(fakePool([meta("Kept", "", 5)]).pool, serverId, { memoryPath }).resolve(pubkey), "Kept");
    assert.equal(statSync(memoryPath).mode & 0o777, 0o600);
    const restarted = new ZellousNames(fakePool([], false).pool, serverId, { waitMs: 20, retryDelayMs: 5, memoryPath, direct: async () => { throw new Error("offline"); } });
    assert.equal(await restarted.resolve(pubkey), "Kept");
    const renamed = new ZellousNames(fakePool([meta("Renamed", "", 9)]).pool, serverId, { memoryPath });
    assert.equal(await renamed.resolve(pubkey), "Renamed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
