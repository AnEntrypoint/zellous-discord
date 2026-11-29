import test from "node:test";
import assert from "node:assert/strict";
import { decide, DEFAULT_WATCHDOG, emptyWatchdogState, type Observation, type WatchdogState } from "../../src/watchdog.js";

const up: Observation = { processes: 1, ready: 200, windowActive: false };
const dead: Observation = { processes: 0, ready: 0, windowActive: false };
const hung: Observation = { processes: 1, ready: 0, windowActive: false };
const config = { ...DEFAULT_WATCHDOG, failuresBeforeRestart: 3, minRestartGapMs: 600000, maxRestartsPerHour: 3 };
const minute = 60000;

function run(state: WatchdogState, observations: Observation[], start = 1_000_000, step = minute): { state: WatchdogState; actions: string[] } {
  const actions: string[] = [];
  let current = state;
  observations.forEach((observation, index) => {
    const decision = decide(current, observation, start + index * step, config);
    actions.push(decision.action + ":" + decision.reason);
    current = decision.state;
  });
  return { state: current, actions };
}

test("a healthy service resets the failure count", () => {
  const out = run({ failures: 2, lastOkAt: null, restarts: [] }, [up]);
  assert.deepEqual(out.actions, ["none:OK"]);
  assert.equal(out.state.failures, 0);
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

test("a witness window pauses the watchdog without counting failures", () => {
  const out = run(emptyWatchdogState(), [dead, { ...dead, windowActive: true }, { ...dead, windowActive: true }, { ...dead, windowActive: true }, dead, dead]);
  assert.deepEqual(out.actions.map((item) => item.split(":")[0]), ["wait", "skip", "skip", "skip", "wait", "restart"]);
});

test("a second service process is reported as a conflict and never restarted", () => {
  const out = run(emptyWatchdogState(), [{ processes: 2, ready: 200, windowActive: false }, { processes: 2, ready: 0, windowActive: false }]);
  assert.deepEqual(out.actions, ["conflict:MORE_THAN_ONE_SERVICE_PROCESS", "conflict:MORE_THAN_ONE_SERVICE_PROCESS"]);
  assert.equal(out.state.restarts.length, 0);
});

test("restarts are spaced at least ten minutes apart and capped at three an hour, then the circuit opens", () => {
  const fast = { ...config, failuresBeforeRestart: 1, minRestartGapMs: 10 * minute };
  let state = emptyWatchdogState();
  const actions: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const decision = decide(state, dead, 1_000_000 + index * 10 * minute, fast);
    actions.push(decision.action);
    state = decision.state;
  }
  assert.deepEqual(actions.slice(0, 4), ["restart", "restart", "restart", "circuit-open"]);
  assert.equal(decide(state, dead, 1_000_000 + 8 * 10 * minute, fast).action, "restart", "after an hour the oldest restart ages out");
  const spaced = decide({ failures: 5, lastOkAt: null, restarts: [1_000_000] }, dead, 1_000_000 + 3 * minute, fast);
  assert.equal(spaced.action, "wait");
  assert.match(spaced.reason, /RECENT_RESTART/);
});
