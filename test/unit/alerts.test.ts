import test from "node:test";
import assert from "node:assert/strict";
import { AlertEngine } from "../../src/alerts.js";

const start = 10_000_000;

function feed(engine: AlertEngine, series: Array<[number, Record<string, number>]>): void {
  for (const [offsetSeconds, values] of series) engine.record({ at: start + offsetSeconds * 1000, values });
}

test("an error line opens log_errors and it resolves once the window passes", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "log.error": 0 }], [30, { "log.error": 1 }]]);
  const opened = engine.evaluate(start + 30000);
  assert.deepEqual(opened.opened, ["log_errors"]);
  assert.deepEqual(engine.evaluate(start + 31000).opened, []);
  feed(engine, [[400, { "log.error": 1 }], [430, { "log.error": 1 }]]);
  const closed = engine.evaluate(start + 430000);
  assert.deepEqual(closed.resolved, ["log_errors"]);
  assert.deepEqual(engine.firing(), []);
});

test("relay publish failures and reconnect failures open their own alerts", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "relay.publish.failed": 0, "voice.discord.reconnect_failures": 0 }], [60, { "relay.publish.failed": 2, "voice.discord.reconnect_failures": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 60000).firing.sort(), ["relay_publish_failed", "voice_reconnect_failed"]);
});

test("voice_broken needs a full minute of continuous broken and idle never alerts", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "voice.broken": 1 }], [30, { "voice.broken": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 30000).firing, []);
  feed(engine, [[60, { "voice.broken": 1 }], [75, { "voice.broken": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 75000).firing, ["voice_broken"]);
  feed(engine, [[90, { "voice.broken": 0 }], [105, { "voice.broken": 0 }]]);
  assert.deepEqual(engine.evaluate(start + 105000).resolved, ["voice_broken"]);
  const idle = new AlertEngine();
  feed(idle, [[0, { "voice.broken": 0, "voice.idle": 1 }], [120, { "voice.broken": 0, "voice.idle": 1 }]]);
  assert.deepEqual(idle.evaluate(start + 120000).firing, []);
});

test("a broken blip shorter than a minute does not alert", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "voice.broken": 0 }], [20, { "voice.broken": 1 }], [40, { "voice.broken": 1 }], [60, { "voice.broken": 0 }]]);
  assert.deepEqual(engine.evaluate(start + 60000).firing, []);
});

test("a counter that does not exist until its first event still opens the alert (found by the live probe)", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "log.info": 3 }], [30, { "log.info": 4, "log.error": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 30000).opened, ["log_errors"]);
});

test("backup_stale fires on a missing, failed or day-and-a-half old backup and clears when a fresh one lands", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "backup.age_seconds": -1, "backup.last_ok": 0 }]]);
  assert.deepEqual(engine.evaluate(start).opened, ["backup_stale"]);
  feed(engine, [[30, { "backup.age_seconds": 3600, "backup.last_ok": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 30000).resolved, ["backup_stale"]);
  feed(engine, [[60, { "backup.age_seconds": 37 * 3600, "backup.last_ok": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 60000).opened, ["backup_stale"]);
  feed(engine, [[90, { "backup.age_seconds": 100, "backup.last_ok": 0 }]]);
  assert.deepEqual(engine.evaluate(start + 90000).firing, ["backup_stale"]);
  const none = new AlertEngine();
  feed(none, [[0, { "log.info": 1 }]]);
  assert.deepEqual(none.evaluate(start).firing, []);
});

test("watchdog_restarted opens when the watchdog restarted the service within the hour and clears when the count ages out", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "watchdog.restarts_last_hour": 0 }]]);
  assert.deepEqual(engine.evaluate(start).firing, []);
  feed(engine, [[30, { "watchdog.restarts_last_hour": 1 }]]);
  assert.deepEqual(engine.evaluate(start + 30000).opened, ["watchdog_restarted"]);
  feed(engine, [[60, { "watchdog.restarts_last_hour": 0 }]]);
  assert.deepEqual(engine.evaluate(start + 60000).resolved, ["watchdog_restarted"]);
});

test("a stale voice-guests roster opens guests_roster_stale only while guests are enabled", () => {
  const engine = new AlertEngine();
  feed(engine, [[0, { "guests.enabled": 1, "guests.roster_overdue_seconds": 40 }]]);
  assert.deepEqual(engine.evaluate(start).opened, []);
  feed(engine, [[60, { "guests.enabled": 1, "guests.roster_overdue_seconds": 140 }]]);
  assert.deepEqual(engine.evaluate(start + 60000).opened, ["guests_roster_stale"]);
  feed(engine, [[90, { "guests.enabled": 1, "guests.roster_overdue_seconds": 3 }]]);
  assert.deepEqual(engine.evaluate(start + 90000).resolved, ["guests_roster_stale"]);
  const off = new AlertEngine();
  feed(off, [[0, { "guests.enabled": 0, "guests.roster_overdue_seconds": 900 }]]);
  assert.deepEqual(off.evaluate(start).opened, []);
});
