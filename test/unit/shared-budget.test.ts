import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { Event } from "nostr-tools";
import { PublishGate } from "../../src/publish-gate.js";
import { SharedBudget } from "../../src/shared-budget.js";

function file(): string {
  return join(mkdtempSync(join(tmpdir(), "zdb-budget-")), "window.log");
}

test("two budgets on one file share the window, so two processes cannot together pass the limit", () => {
  let clock = 1_000_000;
  const path = file();
  const a = new SharedBudget(path, 10, 60000, () => clock);
  const b = new SharedBudget(path, 10, 60000, () => clock);
  a.record(6);
  assert.equal(b.used(), 6);
  assert.equal(b.room(), 4);
  b.record(4);
  assert.equal(a.room(), 0);
  clock += 61000;
  assert.equal(a.used(), 0);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test("waitMs names how long until enough entries leave the window", () => {
  let clock = 1_000_000;
  const budget = new SharedBudget(file(), 4, 60000, () => clock);
  budget.record(1);
  clock += 10000;
  budget.record(3);
  assert.equal(budget.waitMs(1), 50000 + 50);
  clock += 50000;
  assert.equal(budget.waitMs(1), 0);
});

test("acquire waits for room and then records, and fails loudly when the budget never frees up", async () => {
  const path = file();
  const budget = new SharedBudget(path, 2, 400);
  budget.record(2);
  const waited = await budget.acquire(1, 5000);
  assert.ok(waited >= 250, "acquire returned after " + String(waited));
  await assert.rejects(new SharedBudget(path, 1, 600000).acquire(1, 300), /did not free up/);
});

test("the file is pruned when it grows, keeping only the live window", () => {
  let clock = 1_000_000;
  const path = file();
  const budget = new SharedBudget(path, 100000, 1000, () => clock);
  for (let batch = 0; batch < 40; batch += 1) { budget.record(100); clock += 500; }
  assert.ok(statSync(path).size < 16384 + 2000);
  assert.ok(readFileSync(path, "utf8").split("\n").length < 1200);
});

test("the publish gate holds events back when the shared budget has no room and releases them as it frees", () => {
  let clock = 1_000_000;
  const budget = new SharedBudget(file(), 5, 60000, () => clock);
  budget.record(4);
  const gate = new PublishGate({ burst: 50, perMinute: 600, now: () => clock });
  gate.useShared(budget);
  const sent: string[] = [];
  const make = (index: number): Event => ({ id: "i" + String(index), pubkey: "ab".repeat(32), sig: "", kind: 42, created_at: 1, tags: [], content: String(index) });
  for (let index = 0; index < 4; index += 1) gate.submit(make(index), (event) => sent.push(event.content));
  assert.equal(sent.length, 1, "only the one slot left in the shared window may be used");
  assert.equal(gate.stats().depth, 3);
  assert.ok(gate.stats().sharedBlocked >= 1);
  clock += 61000;
  gate.drain();
  assert.equal(sent.length, 4);
});

test("three separate processes pulling from one file never exceed the limit in any window", async () => {
  const path = file();
  const code = "import { SharedBudget } from '" + new URL("../../src/shared-budget.ts", import.meta.url).href + "'; const b = new SharedBudget(process.argv[1], 8, 2000); const out = []; for (let i = 0; i < 10; i += 1) { await b.acquire(1, 60000); out.push(Date.now()); await new Promise((r) => setTimeout(r, Math.random() * 40)); } console.log(JSON.stringify(out));";
  const runs = [0, 1, 2].map(() => new Promise<number[]>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, path], { stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
    child.on("close", (status) => (status === 0 ? resolve(JSON.parse(out) as number[]) : reject(new Error("child exit " + String(status)))));
  }));
  const reported = (await Promise.all(runs)).flat();
  assert.equal(reported.length, 30);
  const times = readFileSync(path, "utf8").split("\n").map(Number).filter((at) => Number.isFinite(at) && at > 0).sort((a, b) => a - b);
  assert.equal(times.length, 30);
  let worst = 0;
  for (const at of times) worst = Math.max(worst, times.filter((time) => time > at - 2000 && time <= at).length);
  assert.ok(worst <= 8, "the worst 2 second window held " + String(worst) + " events across the three processes");
  assert.ok(times[times.length - 1] - times[0] >= 5000, "30 events at 8 per 2 seconds must take at least about 6 seconds");
});

test("tryRecord reserves atomically, refuses when full and recovers from a stale lock file", async () => {
  const path = file();
  const budget = new SharedBudget(path, 3, 60000);
  assert.equal(budget.tryRecord(2), true);
  assert.equal(budget.tryRecord(2), false);
  assert.equal(budget.tryRecord(1), true);
  assert.equal(budget.tryRecord(1), false);
  assert.equal(budget.used(), 3);
  const { writeFileSync, utimesSync, existsSync } = await import("node:fs");
  writeFileSync(path + ".lock", "");
  utimesSync(path + ".lock", new Date(Date.now() - 10000), new Date(Date.now() - 10000));
  const fresh = new SharedBudget(file(), 1, 60000);
  assert.equal(fresh.tryRecord(1), true);
  const stalePath = file();
  writeFileSync(stalePath + ".lock", "");
  utimesSync(stalePath + ".lock", new Date(Date.now() - 10000), new Date(Date.now() - 10000));
  assert.equal(new SharedBudget(stalePath, 1, 60000).tryRecord(1), true);
  assert.equal(existsSync(stalePath + ".lock"), false);
});
