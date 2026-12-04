import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { followRefusal, LAG_ALERT_MS } from "./lib/follow-cadence.mjs";
import { readFailure } from "./lib/live-page.mjs";

const index = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";
const REPOSITORY = "AnEntrypoint/wireweave";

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

export function moveVerdict(compare, now, failure = null) {
  const dates = (compare?.commits ?? []).map((item) => Date.parse(item.commit?.committer?.date)).filter(Number.isFinite);
  const ageMs = dates.length > 0 ? now - Math.min(...dates) : null;
  const why = failure ? failure.source + " failed against the live page: " + failure.reason : ageMs === null ? "the age of the lag could not be read" : ageMs >= LAG_ALERT_MS ? "the lag passed " + String(LAG_ALERT_MS / 3600000) + " h" : "";
  return { alert: why !== "", urgent: Boolean(failure), why, ageMs };
}

export async function judgeMove(live, pinned, now = Date.now(), get = fetch, failure = readFailure(pinned)) {
  const headers = { accept: "application/vnd.github+json", "user-agent": "pin-drift" };
  if (process.env.GH_TOKEN) headers.authorization = "Bearer " + process.env.GH_TOKEN;
  const response = await get("https://api.github.com/repos/" + REPOSITORY + "/compare/" + pinned + "..." + live, { signal: AbortSignal.timeout(30000), headers }).catch(() => null);
  return moveVerdict(response && response.ok ? await response.json() : null, now, failure);
}

export function describeMove(verdict) {
  const behind = verdict.ageMs === null ? "" : " (" + String(Math.floor(verdict.ageMs / 60000)) + " min behind)";
  if (verdict.urgent) return "follow now with the full window: " + verdict.why + behind;
  if (verdict.alert) return "follow now with the full window: " + verdict.why + behind;
  return "follow the newest pin on the 3 h schedule with the full window" + behind + ", red after " + String(LAG_ALERT_MS / 3600000) + " h";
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
  const now = Date.parse("2026-12-04T12:00:00Z");
  const behind = (hours) => ({ commits: [{ commit: { committer: { date: new Date(now - hours * 3600000).toISOString() } } }, { commit: { committer: { date: new Date(now).toISOString() } } }], files: [{ filename: "src/dtag.js" }] });
  if (moveVerdict(behind(5.9), now).alert) throw new Error("a lag under six hours must wait, whatever the diff changes");
  if (!moveVerdict(behind(6), now).alert) throw new Error("a lag of six hours must alert");
  const failed = moveVerdict(behind(0.1), now, { source: "source:truth", reason: "TypeError on load" });
  if (!failed.alert || !failed.urgent || !describeMove(failed).includes("source:truth failed against the live page")) throw new Error("a live-page failure must alert at once and name itself");
  if (!moveVerdict(null, now).alert) throw new Error("an unreadable compare must alert");
  const hour = 3600000;
  const base = { target: "b", live: "b", lastFollowMs: 10 * hour, now: 13 * hour, urgent: "" };
  if (followRefusal(base) !== "") throw new Error("a follow three hours after the last is due");
  if (!followRefusal({ ...base, now: 12.9 * hour }).includes("next scheduled follow")) throw new Error("an early follow must be refused");
  if (followRefusal({ ...base, now: 10.1 * hour, urgent: "source:truth failed" }) !== "") throw new Error("a live-page failure allows an early follow");
  if (!followRefusal({ ...base, target: "a", urgent: "x" }).includes("newest pin")) throw new Error("an intermediate pin must be refused");
  if (followRefusal({ ...base, target: "a", anyway: true }) !== "") throw new Error("the pull request job overrides");
  console.log("PIN_DRIFT_SELF_TEST_PASS cases=17");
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
