import assert from "node:assert/strict";
import test from "node:test";
import { BROWSER_BLOCK_CEILING_MS, BROWSER_SLICE_MS, bodyBudgetMs, browserBlocks, guardMs, loadFactor, until, waitFor } from "../../scripts/lib/wait.mjs";

test("a guard grows with the expected run and with host load, never below the idle size", () => {
  assert.equal(loadFactor(1, 4), 1);
  assert.equal(loadFactor(16, 4), 4);
  assert.equal(guardMs(9000, 1), 66000);
  assert.equal(guardMs(9000, 3), 198000);
});

test("a wait ends as soon as its condition holds, however large its guard", async () => {
  let calls = 0;
  const started = Date.now();
  assert.equal(await waitFor("ready", 60000, () => (++calls === 3 ? "yes" : null), { intervalMs: 5 }), "yes");
  assert.ok(Date.now() - started < 2000);
});

test("a wait ends the moment its party has failed, and says why", async () => {
  const started = Date.now();
  await assert.rejects(waitFor("mirror", 60000, () => false, { intervalMs: 5, failed: () => "browser exited" }), /mirror: browser exited/);
  assert.ok(Date.now() - started < 2000);
  await assert.rejects(waitFor("never", 1, () => false, { intervalMs: 5, guard: 30 }), /never not met in 30ms/);
});

test("each wait gets its own browser block, and a long guard is cut into slices the tool allows", () => {
  const long = until("slow", "false", 9000, { guard: BROWSER_SLICE_MS * 2 + 10000 });
  const body = ["url=x", until("a", "false", 9000, { guard: 40000 }), "eval=1", long, "eval=2"].join("\n");
  const blocks = browserBlocks(body);
  assert.equal(blocks.length, 5);
  assert.deepEqual(blocks.map((block) => [...block.matchAll(/zdbGuard=(\d+)/g)].map((found) => Number(found[1]))), [[40000], [BROWSER_SLICE_MS], [BROWSER_SLICE_MS], [10000], []]);
  assert.equal(long.split("\n").filter((line) => line.includes("if(false)return JSON.stringify(r)")).length, 1);
  for (const block of blocks) assert.ok(bodyBudgetMs(block, 20) <= BROWSER_BLOCK_CEILING_MS);
});
