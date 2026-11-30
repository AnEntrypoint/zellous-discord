import test from "node:test";
import assert from "node:assert/strict";
import { PlayLimiter } from "../../src/soundboard/enforce.js";

test("receive side refuses a gap under 1500 ms and admits 1500 ms", () => {
  const limiter = new PlayLimiter();
  limiter.admit("a", 100000);
  assert.deepEqual(limiter.check("a", 101000, 1000), { ok: false, reason: "cooldown" });
  assert.deepEqual(limiter.check("a", 101499, 1000), { ok: false, reason: "cooldown" });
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
  assert.deepEqual(limiter.check("late", 5000, 1000), { ok: false, reason: "busy" });
  assert.equal(limiter.check("late", 10000, 1000).ok, true);
});

test("a refused play does not count against anyone", () => {
  const limiter = new PlayLimiter();
  limiter.admit("a", 0);
  assert.equal(limiter.check("a", 500, 1000).ok, false);
  assert.equal(limiter.check("a", 1500, 1000).ok, true);
});
