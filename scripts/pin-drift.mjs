import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const index = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";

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
  console.log("PIN_DRIFT_SELF_TEST_PASS cases=8");
}

async function main() {
  const response = await fetch(index, { signal: AbortSignal.timeout(30000), headers: { "cache-control": "no-cache" } });
  if (!response.ok) throw new Error("live Pages index answered " + String(response.status));
  const simulated = Boolean(process.env.PIN_DRIFT_SIMULATE);
  const live = simulated ? "0".repeat(40) : extractPin(await response.text());
  const result = drift(live, pinnedIn(readFileSync("src/config.ts", "utf8")));
  if (simulated) result.message = "SIMULATED DRY RUN (no real drift): " + result.message;
  console.log((result.ok ? "PIN_DRIFT_OK " : "PIN_DRIFT_FAIL ") + result.message);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--self-test")) selfTest();
  else await main();
}
