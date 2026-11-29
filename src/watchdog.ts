export interface WatchdogConfig {
  failuresBeforeRestart: number;
  baseGapMs: number;
  maxRestartsPerHour: number;
  alertRepeatMs: number;
}

export const DEFAULT_WATCHDOG: WatchdogConfig = { failuresBeforeRestart: 3, baseGapMs: 5 * 60 * 1000, maxRestartsPerHour: 3, alertRepeatMs: 30 * 60 * 1000 };

export interface WatchdogState {
  failures: number;
  lastOkAt: number | null;
  restarts: number[];
  circuitOpenAt: number | null;
  alertedAt: number | null;
  capHits: number;
}

export interface Observation {
  processes: number;
  ready: number;
  busy: boolean;
}

export type WatchdogAction = "none" | "skip" | "restart" | "circuit-open" | "wait" | "conflict";

export interface Decision {
  action: WatchdogAction;
  reason: string;
  state: WatchdogState;
  alert: boolean;
  nextGapMs: number;
}

export function emptyWatchdogState(): WatchdogState {
  return { failures: 0, lastOkAt: null, restarts: [], circuitOpenAt: null, alertedAt: null, capHits: 0 };
}

export function requiredGapMs(restartsInHour: number, config: WatchdogConfig): number {
  return config.baseGapMs * 2 ** restartsInHour;
}

export function decide(previous: WatchdogState, observation: Observation, now: number, config: WatchdogConfig = DEFAULT_WATCHDOG): Decision {
  const state: WatchdogState = { ...emptyWatchdogState(), ...previous, restarts: previous.restarts.filter((at) => now - at < 3600000) };
  const nextGapMs = requiredGapMs(state.restarts.length, config);
  if (observation.busy) return { action: "skip", reason: "WITNESS_WINDOW_OR_RESTART_RUNNING", state, alert: false, nextGapMs };
  if (observation.processes > 1) return { action: "conflict", reason: "MORE_THAN_ONE_SERVICE_PROCESS", state, alert: false, nextGapMs };
  if (observation.processes === 1 && observation.ready === 200) {
    state.failures = 0;
    state.lastOkAt = now;
    state.circuitOpenAt = null;
    state.alertedAt = null;
    return { action: "none", reason: "OK", state, alert: false, nextGapMs };
  }
  state.failures += 1;
  const reason = observation.processes === 0 ? "NO_PROCESS" : "NOT_READY";
  if (state.failures < config.failuresBeforeRestart) return { action: "wait", reason, state, alert: false, nextGapMs };
  if (state.restarts.length >= config.maxRestartsPerHour) {
    if (state.circuitOpenAt === null) { state.circuitOpenAt = now; state.capHits += 1; }
    const alert = state.alertedAt === null || now - state.alertedAt >= config.alertRepeatMs;
    if (alert) state.alertedAt = now;
    return { action: "circuit-open", reason: reason + "_RESTART_LIMIT", state, alert, nextGapMs };
  }
  const last = state.restarts.length > 0 ? Math.max(...state.restarts) : null;
  if (last !== null && now - last < nextGapMs) return { action: "wait", reason: reason + "_BACKOFF", state, alert: false, nextGapMs };
  state.restarts.push(now);
  state.failures = 0;
  state.circuitOpenAt = null;
  return { action: "restart", reason, state, alert: false, nextGapMs: requiredGapMs(state.restarts.length, config) };
}
