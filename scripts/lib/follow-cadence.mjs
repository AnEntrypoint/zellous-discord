export const FOLLOW_SPACING_MS = 3600 * 1000;

export function followRefusal({ target, live, lastFollowMs, now, moveClass, anyway }) {
  if (anyway) return "";
  if (live && target !== live) return "live Pages serves " + live + ": follow the newest pin, not an intermediate one";
  if (lastFollowMs !== null && now - lastFollowMs < FOLLOW_SPACING_MS && moveClass !== "format") return "the last follow was " + String(Math.floor((now - lastFollowMs) / 60000)) + " min ago and this move changes no event format: follow again after " + new Date(lastFollowMs + FOLLOW_SPACING_MS).toISOString();
  return "";
}
