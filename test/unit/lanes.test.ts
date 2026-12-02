import test from "node:test";
import assert from "node:assert/strict";
import { InboundLanes } from "../../src/live/lanes.js";

test("a stalled backlog never holds back a live message, and each lane keeps its order", async () => {
  const order: string[] = [];
  let release: () => void = () => undefined;
  const stall = new Promise<void>((resolve) => { release = resolve; });
  const drained: number[] = [];
  const failures: unknown[] = [];
  const lanes = new InboundLanes(1000, (error) => failures.push(error), (count) => drained.push(count));
  lanes.push(10, async () => { await stall; order.push("old1"); });
  lanes.push(20, async () => { throw new Error("bad"); });
  lanes.push(30, async () => { order.push("old2"); });
  lanes.push(2000, async () => { order.push("new1"); });
  lanes.push(2001, async () => { order.push("new2"); });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["new1", "new2"]);
  release();
  await lanes.idle();
  assert.deepEqual(order, ["new1", "new2", "old1", "old2"]);
  assert.deepEqual(drained, [3]);
  assert.equal(failures.length, 1);
});

test("a slow live message holds back its own channel only", async () => {
  const lanes = new InboundLanes(0, () => undefined);
  const order: string[] = [];
  let release = (): void => undefined;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  lanes.push(1, async () => { await slow; order.push("a1"); }, "a");
  lanes.push(2, async () => { order.push("a2"); }, "a");
  lanes.push(3, async () => { order.push("b1"); }, "b");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ["b1"]);
  release();
  await lanes.idle();
  assert.deepEqual(order, ["b1", "a1", "a2"]);
});
