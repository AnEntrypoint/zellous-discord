import assert from "node:assert/strict";
import test from "node:test";
import { BACKLOG_BATCH, BACKLOG_PAUSE_MS, BACKLOG_TRIES, DeletionBacklog } from "../../src/live/gap-backlog.js";
import { GAP_MAX_DELETES, replayGap } from "../../src/live/gap-replay.js";

test("deletions beyond the first twenty after a gap are counted and worked through twenty at a time", async () => {
  const backlog = new DeletionBacklog();
  const removed: string[] = [];
  const mirrored = Array.from({ length: 53 }, (_, index) => String(100 + index));
  const ports = {
    places: async () => ["c"],
    recent: async () => [],
    mirrored: () => mirrored,
    linked: () => false,
    gone: async (_: string, id: string) => id !== "152",
    actual: async () => null,
    bridged: () => [],
    edit: async () => undefined,
    remove: async (_: string, id: string) => { removed.push(id); },
    react: async () => undefined,
    failed: () => undefined
  };
  const full = { ...ports, recent: async () => [{ id: "99" }] };
  const result = await replayGap(0, { ...full, defer: (place: string, id: string) => { backlog.add(ports, place, id); } });
  assert.equal(result.deletes, GAP_MAX_DELETES);
  assert.equal(backlog.left(), 33);
  await backlog.drain();
  assert.equal(removed.length, GAP_MAX_DELETES + BACKLOG_BATCH);
  assert.equal(backlog.left(), 13);
  await backlog.drain();
  assert.equal(backlog.left(), 0);
  assert.equal(removed.length, 52);
  assert.ok(!removed.includes("152"), "a message Discord still has was removed");
  assert.equal(BACKLOG_PAUSE_MS, 60000);
  backlog.close();
});

test("a deletion that cannot be confirmed is tried again and then counted as abandoned", async () => {
  const backlog = new DeletionBacklog();
  const failures: string[] = [];
  backlog.add({ gone: async () => { throw new Error("no access"); }, remove: async () => undefined, failed: (place) => { failures.push(place); } }, "c", "1");
  for (let attempt = 0; attempt < BACKLOG_TRIES; attempt += 1) await backlog.drain();
  assert.equal(failures.length, BACKLOG_TRIES);
  assert.equal(backlog.left(), 0);
  assert.equal(backlog.abandoned, 1);
  backlog.close();
});
