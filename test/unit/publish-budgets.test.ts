import test from "node:test";
import assert from "node:assert/strict";
import type { Event } from "nostr-tools";
import { PublishGate } from "../../src/publish-gate.js";
import { AuthorBudget } from "../../src/live/author-budget.js";
import { NostrAdapter } from "../../src/adapters/nostr.js";
import { loadConfig } from "../../src/config.js";

let serial = 0;
const event = (pubkey: string, kind = 42): Event => ({ id: "id" + String(serial += 1), pubkey, sig: "", kind, created_at: 0, tags: [], content: "" });

function gate(maxQueue = 1000) {
  let clock = 1_000_000;
  const sent: Array<{ event: Event; at: number }> = [];
  const instance = new PublishGate({ burst: 30, perMinute: 84, maxQueue, now: () => clock });
  const submit = (item: Event) => instance.submit(item, (out) => { sent.push({ event: out, at: clock }); });
  const advance = (seconds: number) => { for (let left = 0; left < seconds; left += 1) { clock += 1000; instance.drain(); } };
  return { instance, sent, submit, advance, now: () => clock };
}

test("a quiet author is not made to wait behind one who is flooding, and each author stays in order", () => {
  const h = gate();
  const flood = Array.from({ length: 400 }, () => event("flood"));
  flood.forEach(h.submit);
  const quiet = [event("quiet"), event("quiet")];
  const asked = h.now();
  quiet.forEach(h.submit);
  h.advance(10);
  for (const item of quiet) {
    const out = h.sent.find((entry) => entry.event === item);
    assert.ok(out && out.at - asked <= 5000, "the quiet author waited behind the flood");
  }
  const order = (pubkey: string) => h.sent.filter((entry) => entry.event.pubkey === pubkey).map((entry) => Number(entry.event.id.slice(2)));
  for (const pubkey of ["flood", "quiet"]) assert.deepEqual(order(pubkey), [...order(pubkey)].sort((a, b) => a - b));
});

test("when the queue overflows the busiest author loses events, not the others", () => {
  const h = gate(100);
  const dropped: string[] = [];
  h.instance.onDrop = (_, item) => { dropped.push(item.pubkey); };
  Array.from({ length: 30 }, () => event("first")).forEach(h.submit);
  const quiet = Array.from({ length: 5 }, () => event("quiet"));
  quiet.forEach(h.submit);
  Array.from({ length: 400 }, () => event("flood")).forEach(h.submit);
  assert.ok(dropped.length > 0);
  assert.deepEqual([...new Set(dropped)], ["flood"]);
});

test("each Zellous author and the whole direction have a budget that refills, and a redelivered event keeps its verdict", () => {
  let now = 0;
  const budget = new AuthorBudget({ authorBurst: 3, authorPerMinute: 6, totalBurst: 5, totalPerMinute: 60 }, () => now);
  assert.deepEqual(["a", "b", "c", "d"].map((id) => budget.take("loud", id)), ["carried", "carried", "carried", "author-over"]);
  assert.equal(budget.take("loud", "a"), "carried");
  assert.deepEqual(["e", "f", "g"].map((id) => budget.take("other-" + id, id)), ["carried", "carried", "direction-over"]);
  assert.deepEqual([budget.refusedByAuthor, budget.refusedByDirection], [1, 1]);
  assert.deepEqual([budget.tell("loud"), budget.tell("loud")], [true, false]);
  now = 60000;
  assert.equal(budget.take("loud", "h"), "carried");
  assert.equal(budget.tell("loud"), true);
});

test("a Zellous flood is refused on the way to Discord with one notice a minute, and the backlog after a start is not counted", () => {
  const config = loadConfig({ DISCORD_TOKEN: "control-token", BRIDGE_ZELLOUS_AUTHOR_BURST: "2" });
  assert.deepEqual(config.zellousBudget, { authorBurst: 2, authorPerMinute: 30, totalBurst: 60, totalPerMinute: 120 });
  const marked: string[] = [];
  const startedAt = Date.now();
  const adapter = { startedAt, zellousBudget: new AuthorBudget(config.zellousBudget), logger: { warn: () => undefined }, writer: { markFailed: (id: string) => { marked.push(id); } } };
  const within = (NostrAdapter.prototype as unknown as { withinBudget(raw: object, id: string, channel: string, operation: string): boolean }).withinBudget;
  const send = (id: string, at = startedAt) => within.call(adapter, { pubkey: "ab".repeat(32), created_at: Math.floor(at / 1000) }, id, "805320534370943016", "message.create");
  assert.deepEqual(["1", "2", "3", "4"].map((id) => send(id)), [true, true, false, false]);
  assert.deepEqual(marked, ["3"]);
  assert.equal(send("old", startedAt - 3_600_000), true);
});
