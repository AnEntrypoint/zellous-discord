import test from "node:test";
import assert from "node:assert/strict";
import { whenRelaysOpen } from "../../src/voice/relays-open.js";

const pool = (states: number[]) => ({ relays: new Map(states.map((readyState, index) => [String(index), { ws: { readyState } }])) });

test("the join waits until every relay is open", async () => {
  const relays = pool([0, 0, 0]);
  const opened = [20, 60, 120].map((after, index) => setTimeout(() => { relays.relays.get(String(index))!.ws.readyState = 1; }, after));
  const began = Date.now();
  assert.equal(await whenRelaysOpen(relays, 2, 2000, 4000), 3);
  assert.ok(Date.now() - began >= 110);
  opened.forEach(clearTimeout);
});

test("a relay that stays shut costs the grace once enough are open", async () => {
  const began = Date.now();
  assert.equal(await whenRelaysOpen(pool([1, 1, 0]), 2, 150, 4000), 2);
  const waited = Date.now() - began;
  assert.ok(waited >= 150 && waited < 1500, String(waited));
});

test("too few open relays hold the join only until the cap", async () => {
  const began = Date.now();
  assert.equal(await whenRelaysOpen(pool([1, 0, 0]), 2, 50, 250), 1);
  assert.ok(Date.now() - began >= 250);
});
