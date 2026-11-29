export interface WatchdogConfig {
  failuresBeforeRestart: number;
  minRestartGapMs: number;
  maxRestartsPerHour: number;
}

export const DEFAULT_WATCHDOG: WatchdogConfig = { failuresBeforeRestart: 3, minRestartGapMs: 10 * 60 * 1000, maxRestartsPerHour: 3 };

export interface WatchdogState {
  failures: number;
  lastOkAt: number | null;
  restarts: number[];
}

export interface Observation {
  processes: number;
  ready: number;
  windowActive: boolean;
}

export type WatchdogAction = "none" | "skip" | "restart" | "circuit-open" | "wait" | "conflict";

export interface Decision {
  action: WatchdogAction;
  reason: string;
  state: WatchdogState;
}

export function emptyWatchdogState(): WatchdogState {
  return { failures: 0, lastOkAt: null, restarts: [] };
}

export function decide(previous: WatchdogState, observation: Observation, now: number, config: WatchdogConfig = DEFAULT_WATCHDOG): Decision {
  const state: WatchdogState = { failures: previous.failures, lastOkAt: previous.lastOkAt, restarts: previous.restarts.filter((at) => now - at < 3600000) };
  if (observation.windowActive) return { action: "skip", reason: "WITNESS_WINDOW_ACTIVE", state };
  if (observation.processes > 1) return { action: "conflict", reason: "MORE_THAN_ONE_SERVICE_PROCESS", state };
  if (observation.processes === 1 && observation.ready === 200) {
    state.failures = 0;
    state.lastOkAt = now;
    return { action: "none", reason: "OK", state };
  }
  state.failures += 1;
  const reason = observation.processes === 0 ? "NO_PROCESS" : "NOT_READY";
  if (state.failures < config.failuresBeforeRestart) return { action: "wait", reason, state };
  const last = state.restarts.length > 0 ? Math.max(...state.restarts) : null;
  if (last !== null && now - last < config.minRestartGapMs) return { action: "wait", reason: reason + "_RECENT_RESTART", state };
  if (state.restarts.length >= config.maxRestartsPerHour) return { action: "circuit-open", reason: reason + "_RESTART_LIMIT", state };
  state.restarts.push(now);
  state.failures = 0;
  return { action: "restart", reason, state };
}
