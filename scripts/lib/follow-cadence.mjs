export const FOLLOW_INTERVAL_MS = 3 * 3600 * 1000;
export const LAG_ALERT_MS = 6 * 3600 * 1000;

export function followRefusal({ target, live, lastFollowMs, now, urgent, anyway }) {
  if (anyway) return "";
  if (live && target !== live) return "live Pages serves " + live + ": follow the newest pin, not an intermediate one";
  if (!urgent && lastFollowMs !== null && now - lastFollowMs < FOLLOW_INTERVAL_MS) return "the next scheduled follow is due at " + new Date(lastFollowMs + FOLLOW_INTERVAL_MS).toISOString() + "; follow sooner only when a live-page witness fails or the page throws on load (PIN_FOLLOW_URGENT=<reason>)";
  return "";
}
