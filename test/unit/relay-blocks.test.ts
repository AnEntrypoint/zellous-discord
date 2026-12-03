import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RelayPool } from "wireweave/relay-pool";
import { BLOCK_BASE_MS, PROBE_WAIT_MS, RelayBlocks, refusalKind, statedWaitMs, type BlockablePool } from "../../src/relay-blocks.js";
import { connectivityFeatures, relayStateFrom, relaysBelowFloor } from "../../src/connectivity.js";
import { ALERT_RULES, AlertEngine } from "../../src/alerts.js";

const urls = ["wss://a.example", "wss://b.example", "wss://c.example", "wss://d.example"];
const REFUSAL = "rejected: your IP has been temporarily blocked";

test("a refusal of the sender is told apart from a refusal of one event", () => {
  assert.equal(refusalKind(REFUSAL), "blocked");
  assert.equal(refusalKind("rate-limited: too many events from your IP"), "rate-limited");
  for (const other of ["blocked: kind 4 is not accepted here", "invalid: bad signature", "duplicate: have it", "timeout"]) assert.equal(refusalKind(other), null, other);
  assert.equal(statedWaitMs("rate-limited: retry in 90 seconds"), 90000);
  assert.equal(statedWaitMs(REFUSAL), null);
});

test("the backoff doubles, ignores late refusals, sends one probe and clears only on an accept after it", () => {
  let now = 1000;
  const blocks = new RelayBlocks(() => now);
  blocks.rejected(urls[0], REFUSAL);
  blocks.rejected(urls[0], REFUSAL);
  assert.equal(blocks.list()[0].level, 1);
  blocks.accepted(urls[0]);
  assert.deepEqual(blocks.urls(), [urls[0]]);
  assert.equal(blocks.withhold(urls[0]), true);
  now += BLOCK_BASE_MS;
  assert.equal(blocks.withhold(urls[0]), false);
  assert.equal(blocks.withhold(urls[0]), true);
  blocks.rejected(urls[0], REFUSAL);
  assert.equal(blocks.list()[0].until - now, 2 * BLOCK_BASE_MS);
  now += 2 * BLOCK_BASE_MS;
  assert.equal(blocks.withhold(urls[0]), false);
  now += PROBE_WAIT_MS;
  assert.equal(blocks.withhold(urls[0]), false);
  blocks.accepted(urls[0]);
  assert.deepEqual(blocks.urls(), []);
});

test("the backoff survives a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "zdb-blocks-"));
  try {
    const first = new RelayBlocks(() => 5000);
    first.persistTo(join(dir, "relay-blocks.json"), urls);
    first.rejected(urls[1], REFUSAL);
    first.rejected("ws://127.0.0.1:44443", REFUSAL);
    const second = new RelayBlocks(() => 6000);
    second.persistTo(join(dir, "relay-blocks.json"), urls);
    assert.equal(second.withhold(urls[1]), true);
    assert.deepEqual(second.urls(), [urls[1]]);
    assert.equal(readFileSync(join(dir, "relay-blocks.json"), "utf8").includes("127.0.0.1"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the wireweave pool stops sending events to a refusing relay, keeps the socket, and the others still get them", () => {
  const sent: Record<string, number> = {};
  const sockets = new Map<string, FakeSocket>();
  class FakeSocket {
    readyState = 1;
    onmessage: ((event: { data: string }) => void) | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(readonly url: string) { sockets.set(url, this); }
    send(data: string): void { if (data.startsWith('["EVENT"')) sent[this.url] = (sent[this.url] ?? 0) + 1; }
    close(): void { this.readyState = 3; }
  }
  const pool = new RelayPool({ relays: urls, WebSocketImpl: FakeSocket, autoRotate: false, verifyEvent: () => true }) as unknown as { budget: unknown; relays: Map<string, unknown>; connect(): void; disconnect(): void; publish(event: unknown): unknown };
  pool.budget = null;
  const blocks = new RelayBlocks();
  blocks.attach(pool as unknown as BlockablePool);
  pool.connect();
  const event = (n: number) => ({ id: String(n).padStart(64, "0"), pubkey: "a".repeat(64), kind: 42, created_at: 1, tags: [], content: "x", sig: "b".repeat(128) });
  try {
    pool.publish(event(1));
    sockets.get(urls[2])!.onmessage!({ data: JSON.stringify(["OK", event(1).id, false, REFUSAL]) });
    pool.publish(event(2));
    pool.publish(event(3));
    assert.deepEqual(urls.map((url) => sent[url]), [3, 3, 1, 3]);
    assert.equal(sockets.get(urls[2])!.readyState, 1);
    assert.equal(pool.relays.size, 4);
  } finally { pool.disconnect(); }
});

test("a refusing relay does not count, the alert fires below four usable relays and the quorum stays three", () => {
  const five = [...urls, "wss://fifth.example"];
  assert.equal(relaysBelowFloor(relayStateFrom(five, five, () => 1, 3)), false);
  const one = relayStateFrom(five, five, () => 1, 3, [five[2]]);
  assert.deepEqual([one.connected.length, relaysBelowFloor(one)], [4, false]);
  const two = relayStateFrom(five, five, () => 1, 3, [five[1], five[2]]);
  assert.deepEqual([two.connected.length, two.blocked, relaysBelowFloor(two), connectivityFeatures(null, two)], [3, [five[1], five[2]], true, []]);
  const three = relayStateFrom(five, five, () => 1, 3, [five[0], five[1], five[2]]);
  assert.deepEqual(connectivityFeatures(null, three), ["relays-below-quorum"]);
  const engine = new AlertEngine(ALERT_RULES.filter((rule) => rule.name === "relays_at_floor"));
  for (let at = 0; at <= 75000; at += 15000) engine.record({ at, values: { "relays.at_floor": 1 } });
  assert.deepEqual(engine.evaluate(75000).firing, ["relays_at_floor"]);
});
