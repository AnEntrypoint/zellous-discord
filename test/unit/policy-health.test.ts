import test from "node:test";
import assert from "node:assert/strict";
import { PolicyHealth } from "../../src/live/policy-health.js";

test("a first policy read that fails is retried at once instead of after the probe interval", async () => {
  let asked = 0;
  const reads = new PolicyHealth({ serverId: "a".repeat(64) + ":s", relays: 1, waitMs: 40, retryMs: 20, read: () => undefined, good: () => undefined, pool: { subscribe: (_id, _filters, _onEvent, onEose) => { asked += 1; if (asked === 3) queueMicrotask(() => onEose?.("wss://one")); }, unsubscribe: () => undefined } });
  reads.start();
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(reads.hasRead(), "read after " + String(asked) + " asks");
  assert.equal(reads.failedReads, 2);
  assert.equal(asked, 3, "once read, the probe interval takes over again");
  assert.deepEqual(reads.report().answeredBeforeFirstRead, [0, 0]);
  assert.ok((reads.report().firstReadAfterMs ?? 0) >= 80);
  reads.close();
});

test("closing stops the retries", async () => {
  let asked = 0;
  const reads = new PolicyHealth({ serverId: "a".repeat(64) + ":s", relays: 1, waitMs: 20, retryMs: 10, read: () => undefined, good: () => undefined, pool: { subscribe: () => { asked += 1; }, unsubscribe: () => undefined } });
  reads.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  reads.close();
  const then = asked;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(asked, then);
});
