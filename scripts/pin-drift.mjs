import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { classifyCompare, formatCompare } from "./lib/wireweave-wire.mjs";

const index = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";
const REPOSITORY = "AnEntrypoint/wireweave";
export const LAG_ALERT_MS = 3 * 3600 * 1000;

export function extractPin(indexText) {
  const match = /wireweave@([0-9a-f]{40})/.exec(indexText);
  return match ? match[1] : null;
}

export function pinnedIn(configText) {
  const match = /LIVE_WIREWEAVE_PIN = "([0-9a-f]{40})"/.exec(configText);
  return match ? match[1] : null;
}

export function drift(live, pinned) {
  if (!live) return { ok: false, message: "live Pages index names no wireweave pin" };
  if (!pinned) return { ok: false, message: "src/config.ts names no LIVE_WIREWEAVE_PIN" };
  if (live !== pinned) return { ok: false, message: "live Pages serves wireweave " + live + " but the bridge pins " + pinned + "; run: npm run pin:follow -- " + live };
  return { ok: true, message: "live Pages pin " + live + " equals the bridge pin" };
}

export function moveVerdict(compare, manifests, now) {
  const format = formatCompare(compare);
  const wire = classifyCompare(compare, manifests);
  const dates = (compare?.commits ?? []).map((item) => Date.parse(item.commit?.committer?.date)).filter(Number.isFinite);
  const ageMs = dates.length > 0 ? now - Math.min(...dates) : null;
  if (format.length > 0) return { class: "format", reasons: format, alert: true, ageMs };
  return { class: wire.length > 0 ? "protocol" : "other", reasons: wire, alert: ageMs === null || ageMs >= LAG_ALERT_MS, ageMs };
}

export async function judgeMove(live, pinned, now = Date.now(), get = fetch) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "pin-drift" };
  if (process.env.GH_TOKEN) headers.authorization = "Bearer " + process.env.GH_TOKEN;
  const read = async (url, as) => { const response = await get(url, { signal: AbortSignal.timeout(30000), headers: as === "text" ? { "user-agent": "pin-drift" } : headers }).catch(() => null); return response && response.ok ? await response[as]() : null; };
  const compare = await read("https://api.github.com/repos/" + REPOSITORY + "/compare/" + pinned + "..." + live, "json");
  let manifests = null;
  if (compare?.files?.some((file) => file.filename === "package.json")) {
    const [before, after] = await Promise.all([pinned, live].map((ref) => read("https://raw.githubusercontent.com/" + REPOSITORY + "/" + ref + "/package.json", "text")));
    if (before && after) manifests = { before, after };
  }
  return moveVerdict(compare, manifests, now);
}

export function describeMove(verdict) {
  const lag = verdict.ageMs === null ? "" : " (" + String(Math.floor(verdict.ageMs / 60000)) + " min behind, alerts after " + String(LAG_ALERT_MS / 3600000) + " h)";
  if (verdict.class === "format") return "event format change, follow at once with the full window: " + verdict.reasons.slice(0, 6).join("; ");
  if (verdict.class === "protocol") return "wire files changed, follow to the newest pin within the hour rule, with the full window" + lag + ": " + verdict.reasons.slice(0, 6).join("; ");
  return "move outside the wire, follow to the newest pin with the short check and no restart" + lag;
}

function selfTest() {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  if (extractPin('<script src="https://cdn/wireweave@' + a + '/x.js">') !== a) throw new Error("extract failed");
  if (extractPin("nothing") !== null) throw new Error("missing pin not null");
  if (pinnedIn('export const LIVE_WIREWEAVE_PIN = "' + b + '";') !== b) throw new Error("pinnedIn failed");
  if (!drift(a, a).ok) throw new Error("equal pins must pass");
  if (drift(a, b).ok) throw new Error("drift must fail");
  if (!drift(a, b).message.includes("pin:follow -- " + a)) throw new Error("message must name the fix");
  if (drift(null, b).ok || drift(a, null).ok) throw new Error("missing pin must fail");
  if (!drift("0".repeat(40), b).message.includes("0".repeat(40))) throw new Error("simulated drift must name the sha");
  const now = Date.parse("2026-12-03T12:00:00Z");
  const policyOnly = { status: "ahead", total_commits: 1, files: [{ filename: "src/policy/resolve.js", patch: "+const tags = [['d', x]];" }, { filename: "src/chat.js", patch: "+const slowed = 1;" }] };
  const at = (hours) => ({ commit: { committer: { date: new Date(now - hours * 3600000).toISOString() } } });
  const quiet = { status: "ahead", total_commits: 2, commits: [at(2), at(1)], files: [{ filename: "src/dm.js", patch: "+const a = 1;" }] };
  if (moveVerdict(quiet, null, now).alert || moveVerdict(quiet, null, now).class !== "other") throw new Error("a young move outside the wire must wait");
  if (!moveVerdict({ ...quiet, commits: [at(3), at(1)] }, null, now).alert) throw new Error("a bridge three hours behind must alert");
  const inside = moveVerdict({ ...policyOnly, commits: [at(2)] }, null, now);
  if (inside.alert || inside.class !== "protocol" || !describeMove(inside).includes("src/chat.js")) throw new Error("policy internals must wait for the lag limit");
  if (!moveVerdict({ ...policyOnly, commits: [at(4)] }, null, now).alert) throw new Error("policy internals must alert once the lag passes three hours");
  for (const files of [[{ filename: "src/dtag.js", patch: "+x" }], [{ filename: "src/voice-guests-schema.js", patch: "+x" }], [{ filename: "src/chat.js", patch: "+  tags: [['e', root]]," }], [{ filename: "src/policy/index.js", patch: "-export { decide, filters } from './decide.js';\n+export { decide } from './decide.js';" }], [{ filename: "src/chat.js" }]]) {
    const format = moveVerdict({ ...policyOnly, commits: [at(0)], files }, null, now);
    if (!format.alert || format.class !== "format") throw new Error("a format change must alert at once: " + JSON.stringify(files));
  }
  if (moveVerdict({ ...policyOnly, commits: [at(0)], files: [{ filename: "src/policy/index.js", patch: "-export { decide } from './decide.js';\n+export { decide, slowmodeFor } from './decide.js';" }] }, null, now).class === "format") throw new Error("an added export is not a format change");
  if (!moveVerdict(null, null, now).alert) throw new Error("an unreadable compare must alert");
  console.log("PIN_DRIFT_SELF_TEST_PASS cases=18");
}

async function main() {
  const response = await fetch(index, { signal: AbortSignal.timeout(30000), headers: { "cache-control": "no-cache" } });
  if (!response.ok) throw new Error("live Pages index answered " + String(response.status));
  const simulated = Boolean(process.env.PIN_DRIFT_SIMULATE);
  const live = simulated ? "0".repeat(40) : extractPin(await response.text());
  const result = drift(live, pinnedIn(readFileSync("src/config.ts", "utf8")));
  if (simulated) result.message = "SIMULATED DRY RUN (no real drift): " + result.message;
  const pinned = pinnedIn(readFileSync("src/config.ts", "utf8"));
  const verdict = !result.ok && !simulated && live && pinned ? await judgeMove(live, pinned) : null;
  const waiting = verdict !== null && !verdict.alert;
  console.log((result.ok ? "PIN_DRIFT_OK " : waiting ? "PIN_DRIFT_WAIT " : "PIN_DRIFT_FAIL ") + result.message + (verdict ? " | " + describeMove(verdict) : ""));
  process.exitCode = result.ok || waiting ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--self-test")) selfTest();
  else await main();
}
