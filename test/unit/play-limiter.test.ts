import test from "node:test";
import assert from "node:assert/strict";
import { PlayLimiter } from "../../src/soundboard/enforce.js";

test("receive side refuses a gap under 1500 ms and admits 1500 ms", () => {
  const limiter = new PlayLimiter();
  limiter.admit("a", 100000);
  assert.deepEqual(limiter.check("a", 101000, 1000), { ok: false, reason: "cooldown", waitMs: 1500 });
  assert.deepEqual(limiter.check("a", 101499, 1000), { ok: false, reason: "cooldown", waitMs: 1001 });
  assert.deepEqual(limiter.check("a", 101500, 1000), { ok: true });
});

test("send side refuses a gap under 2500 ms", () => {
  const limiter = new PlayLimiter();
  limiter.admit("a", 0);
  assert.equal(limiter.check("a", 2499, 0).ok, false);
  assert.equal(limiter.check("a", 2500, 0).ok, true);
});

test("six admitted plays fill the room for 10 s and the window slides", () => {
  const limiter = new PlayLimiter();
  for (let index = 0; index < 6; index += 1) { assert.equal(limiter.check("s" + String(index), 1000 * index, 1000).ok, true); limiter.admit("s" + String(index), 1000 * index); }
  assert.deepEqual(limiter.check("late", 5000, 1000), { ok: false, reason: "busy", waitMs: 5000 });
  assert.equal(limiter.check("late", 10000, 1000).ok, true);
});

test("a refused play does not count against anyone", () => {
  const limiter = new PlayLimiter();
  limiter.admit("a", 0);
  assert.equal(limiter.check("a", 500, 1000).ok, false);
  assert.equal(limiter.check("a", 1500, 1000).ok, true);
});

test("the schema doc test vector gives the documented verdicts in order", () => {
  const limiter = new PlayLimiter();
  const vector: Array<[string, number, string]> = [["A", 0, "ok"], ["A", 1400, "cooldown"], ["A", 1500, "ok"], ["B", 1600, "ok"], ["A", 4000, "ok"], ["B", 4100, "ok"], ["C", 5000, "ok"], ["A", 6600, "busy"], ["B", 6700, "busy"], ["C", 7600, "busy"], ["D", 8000, "busy"], ["A", 9900, "busy"], ["D", 10000, "ok"], ["A", 10001, "busy"], ["B", 10100, "busy"]];
  for (const [sender, at, expected] of vector) {
    const verdict = limiter.check(sender, at, 1000);
    assert.equal(verdict.ok ? "ok" : verdict.reason, expected, sender + "@" + String(at));
    if (verdict.ok) limiter.admit(sender, at);
  }
  const sending = new PlayLimiter();
  assert.equal(sending.check("A", 0, 0).ok, true);
  sending.admit("A", 0);
  assert.equal(sending.check("A", 2400, 0).ok, false);
  assert.equal(sending.check("A", 2500, 0).ok, true);
});
