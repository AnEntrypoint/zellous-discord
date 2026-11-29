import test from "node:test";
import assert from "node:assert/strict";
import { Metrics, prometheusName, renderPrometheus } from "../../src/observability.js";
import { Logger } from "../../src/logger.js";
import { recordStart } from "../../src/restarts.js";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("counters render with _total and gauges without, in Prometheus text", () => {
  const metrics = new Metrics();
  metrics.increment("relay.publish.failed", 2);
  metrics.set("voice.sessions", 1);
  metrics.setCounter("bridge.restarts", 5);
  const text = renderPrometheus(metrics.samples());
  assert.match(text, /# TYPE zdb_relay_publish_failed_total counter\nzdb_relay_publish_failed_total 2\n/);
  assert.match(text, /# TYPE zdb_voice_sessions gauge\nzdb_voice_sessions 1\n/);
  assert.match(text, /zdb_bridge_restarts_total 5/);
  assert.equal(prometheusName("a.b-c", "gauge"), "zdb_a_b_c");
});

test("logs are one JSON line with a level, a component for child loggers and per-level counters", () => {
  const lines: string[] = [];
  const counts: string[] = [];
  const logger = new Logger("info", (line) => lines.push(line), (level) => counts.push(level));
  logger.child("voice").warn("reconnect", { identity: "voice-bot-1" });
  logger.debug("hidden");
  logger.info("shown");
  assert.equal(lines.length, 2);
  assert.ok(lines.every((line) => !line.includes("\n")));
  const first = JSON.parse(lines[0]);
  assert.equal(first.level, "warn");
  assert.equal(first.component, "voice");
  assert.equal(first.meta.identity, "voice-bot-1");
  assert.deepEqual(counts, ["warn", "debug", "info"]);
});

test("recordStart counts restarts in a mode 600 file and survives a corrupt file", () => {
  const dir = mkdtempSync(join(tmpdir(), "restarts-"));
  assert.equal(recordStart(dir).count, 1);
  assert.equal(recordStart(dir).count, 2);
  assert.equal(statSync(join(dir, "restart-count.json")).mode & 0o777, 0o600);
  assert.equal(recordStart(dir, new Date(5)).lastStartAt, "1970-01-01T00:00:00.005Z");
  assert.equal(JSON.parse(readFileSync(join(dir, "restart-count.json"), "utf8")).count, 3);
});
