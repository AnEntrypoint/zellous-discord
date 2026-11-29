import test from "node:test";
import assert from "node:assert/strict";
import { decide, DEFAULT_WATCHDOG, emptyWatchdogState, requiredGapMs, type Observation, type WatchdogState } from "../../src/watchdog.js";

const up: Observation = { processes: 1, ready: 200, busy: false };
const dead: Observation = { processes: 0, ready: 0, busy: false };
const hung: Observation = { processes: 1, ready: 0, busy: false };
const config = { ...DEFAULT_WATCHDOG, failuresBeforeRestart: 3, baseGapMs: 5 * 60000, maxRestartsPerHour: 3 };
const minute = 60000;

function run(state: WatchdogState, observations: Observation[], start = 1_000_000, step = minute): { state: WatchdogState; actions: string[]; alerts: boolean[] } {
  const actions: string[] = [];
  const alerts: boolean[] = [];
  let current = state;
  observations.forEach((observation, index) => {
    const decision = decide(current, observation, start + index * step, config);
    actions.push(decision.action + ":" + decision.reason);
    alerts.push(decision.alert);
    current = decision.state;
  });
  return { state: current, actions, alerts };
}

test("a healthy service resets the failure count and closes a circuit", () => {
  const out = run({ ...emptyWatchdogState(), failures: 2, circuitOpenAt: 5, alertedAt: 5 }, [up]);
  assert.deepEqual(out.actions, ["none:OK"]);
  assert.equal(out.state.failures, 0);
  assert.equal(out.state.circuitOpenAt, null);
});

test("a dead process is restarted only after three consecutive failed checks", () => {
  const out = run(emptyWatchdogState(), [dead, dead, dead]);
  assert.deepEqual(out.actions, ["wait:NO_PROCESS", "wait:NO_PROCESS", "restart:NO_PROCESS"]);
  assert.equal(out.state.restarts.length, 1);
  assert.equal(out.state.failures, 0);
});

test("a hung process (alive but not ready) is treated the same and a blip does not restart", () => {
  assert.deepEqual(run(emptyWatchdogState(), [hung, hung, hung]).actions, ["wait:NOT_READY", "wait:NOT_READY", "restart:NOT_READY"]);
  assert.deepEqual(run(emptyWatchdogState(), [dead, up, dead, up, dead]).actions.map((item) => item.split(":")[0]), ["wait", "none", "wait", "none", "wait"]);
});

test("a ready service is never restarted, whatever else is wrong with it (degraded-idle voice, alerts, a gateway outage)", () => {
  const out = run(emptyWatchdogState(), Array.from({ length: 30 }, () => up));
  assert.ok(out.actions.every((action) => action === "none:OK"));
  assert.equal(out.state.restarts.length, 0);
});

test("a running window or restart (the lock files) pauses the watchdog without counting failures", () => {
  const busy = { ...dead, busy: true };
  const out = run(emptyWatchdogState(), [dead, busy, busy, busy, dead, dead]);
  assert.deepEqual(out.actions.map((item) => item.split(":")[0]), ["wait", "skip", "skip", "skip", "wait", "restart"]);
});

test("a second service process is reported as a conflict and never restarted", () => {
  const out = run(emptyWatchdogState(), [{ processes: 2, ready: 200, busy: false }, { processes: 2, ready: 0, busy: false }]);
  assert.deepEqual(out.actions, ["conflict:MORE_THAN_ONE_SERVICE_PROCESS", "conflict:MORE_THAN_ONE_SERVICE_PROCESS"]);
  assert.equal(out.state.restarts.length, 0);
});

test("restarts back off 10 then 20 minutes and stop at three an hour", () => {
  assert.equal(requiredGapMs(0, config), 5 * minute);
  assert.equal(requiredGapMs(1, config), 10 * minute);
  assert.equal(requiredGapMs(2, config), 20 * minute);
  let state = emptyWatchdogState();
  const log: string[] = [];
  for (let at = 0; at <= 59; at += 1) {
    const decision = decide(state, dead, 1_000_000 + at * minute, config);
    state = decision.state;
    if (decision.action === "restart") log.push("restart@" + String(at));
  }
  assert.deepEqual(log, ["restart@2", "restart@12", "restart@32"]);
  assert.equal(state.restarts.length, 3);
});

test("the cap writes one alert, repeats it only after 30 minutes and counts the cap once per episode; an hour later a restart is allowed again", () => {
  let state = emptyWatchdogState();
  const alerts: number[] = [];
  const actions = new Map<string, number>();
  let episodes = 0;
  for (let at = 0; at <= 100; at += 1) {
    const before = state.circuitOpenAt;
    const decision = decide(state, dead, 1_000_000 + at * minute, config);
    state = decision.state;
    assert.ok(state.restarts.length <= 3, "more than three restarts inside an hour at minute " + String(at));
    if (before === null && state.circuitOpenAt !== null) episodes += 1;
    actions.set(decision.action, (actions.get(decision.action) ?? 0) + 1);
    if (decision.alert) alerts.push(at);
  }
  assert.equal(actions.get("circuit-open") !== undefined, true);
  assert.equal(alerts.length >= 2, true);
  assert.equal(alerts[0], 35);
  assert.equal(alerts[1] - alerts[0] >= 30, true);
  assert.equal(state.capHits, episodes);
  assert.ok(episodes >= 1);
  assert.equal(actions.get("restart"), 5, "three restarts in the first hour, then one each time an old restart ages out (63 and 83), never more than three inside any hour");
});
