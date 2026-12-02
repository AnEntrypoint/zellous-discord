import assert from "node:assert/strict";
import test from "node:test";
import { publishWithRetry } from "../../src/live/publish-confirm.js";

test("a message no relay took is tried again before it counts as failed", async () => {
  const waits: number[] = [];
  const pause = async (ms: number) => { waits.push(ms); };
  let calls = 0;
  assert.equal(await publishWithRetry(async () => ++calls === 3, [4000, 15000], pause), true);
  assert.deepEqual(waits, [4000, 15000]);
  calls = 0;
  assert.equal(await publishWithRetry(async () => { calls += 1; return false; }, [1, 2], pause), false);
  assert.equal(calls, 3);
});
