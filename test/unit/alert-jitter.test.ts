import test from "node:test";
import assert from "node:assert/strict";
import { ALERT_RULES, AlertEngine } from "../../src/alerts.js";

test("a condition that holds stays firing when the timer runs a millisecond early or late", () => {
  const engine = new AlertEngine(ALERT_RULES.filter((rule) => rule.name === "relays_below_quorum"));
  const gaps = [30000, 30001, 29999, 29998, 30002, 29999, 30000, 29997];
  let at = 0;
  for (const gap of [0, ...gaps]) {
    at += gap;
    engine.record({ at, values: { "relays.below_quorum": 1 } });
    assert.equal(engine.evaluate(at).firing.length === 1, at >= 59000, "at " + String(at));
  }
});

test("a condition held for less than a minute does not fire", () => {
  const engine = new AlertEngine(ALERT_RULES.filter((rule) => rule.name === "relays_below_quorum"));
  engine.record({ at: 0, values: { "relays.below_quorum": 1 } });
  engine.record({ at: 30000, values: { "relays.below_quorum": 1 } });
  assert.deepEqual(engine.evaluate(30000).firing, []);
});
