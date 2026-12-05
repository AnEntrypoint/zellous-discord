import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { judgeWitness, readFailure, recordRun } from "./live-page.mjs";

const RELOADED = /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/;
const GONE = /error=fetch failed|Connection refused \(os error 111\)|gm MCP server exited|gm MCP \S+ gave no answer/;
const UNANSWERED = /browser driver gave no result for ([a-z0-9 ]+?(?: reset)?):|gm MCP (\S+) gave no answer in (\d+)ms/;
const BOOT_ERROR = /\[zellous boot\] (?!Took longer than)/;
const OWN_MODULE = /Failed to fetch dynamically imported module: https:\/\/anentrypoint\.github\.io\/zellous\/b\/[0-9a-f]+\//;
export const REDEPLOY_WINDOW_S = 900;

export function redeployedAround(lastModified, failedAt) {
  const deployed = Date.parse(String(lastModified ?? ""));
  if (!Number.isFinite(deployed)) return null;
  const seconds = Math.round((failedAt - deployed) / 1000);
  return seconds <= REDEPLOY_WINDOW_S ? seconds : null;
}

const REAPED = /evt: browser-reaped root=\S*zellous-discord pid=(\d+) runner_pid=(\d+) reason=untracked-idle age_s=(\d+)/;

export function reapedByGuard(added) {
  const found = REAPED.exec(String(added));
  return found ? { pid: Number(found[1]), by: Number(found[2]), ageSeconds: Number(found[3]) } : null;
}

export function browserCause(message, added = "") {
  const text = String(message);
  if (text.includes("browser session too old to post")) return { cause: "the browser was too old to post into and nothing was posted by that step", harness: true, retry: false };
  if (BOOT_ERROR.test(text) && OWN_MODULE.test(text)) return { cause: "the live page threw while booting: it could not load a module of its own build", harness: false, retry: false, retryIfRedeployed: true };
  if (BOOT_ERROR.test(text)) return { cause: "the live page threw while booting", harness: false, retry: false };
  if (text.includes("browser warmup failed") && RELOADED.test(text)) return { cause: "the page reloaded itself during warmup, which zellous boot.js does once when boot takes over 25 s", harness: true, retry: true };
  const reaped = GONE.test(text) ? reapedByGuard(added) : null;
  if (reaped) return { cause: "the host browser guard (pid " + String(reaped.by) + ") reaped browser pid " + String(reaped.pid) + " at age " + String(reaped.ageSeconds) + " s as untracked-idle while this run was using it", harness: true, retry: false, retryReadOnly: reaped.ageSeconds <= 270 };
  const silent = UNANSWERED.exec(text);
  if (silent) return { cause: "driver not answering: " + (silent[1] ? "no result for " + silent[1] : "no answer to " + silent[2] + " in " + silent[3] + " ms"), harness: true, retry: false };
  if (GONE.test(text)) return { cause: "the browser or its driver went away mid-run", harness: true, retry: false };
  return { cause: "the witness failed against the live page", harness: false, retry: false };
}

function judged(found, said, source) {
  const dir = mkdtempSync(join(tmpdir(), "zdb-cause-"));
  try {
    const paths = { run: join(dir, "run.json"), failure: join(dir, "failure.json") };
    recordRun(found.harness ? "harness" : "page", found.cause, paths.run);
    assert.equal(judgeWitness("witness", true, 0, "pin", paths), said);
    assert.equal(readFailure("pin", paths.failure)?.source ?? null, source, "only a page failure makes the pin urgent");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function selfTest() {
  const reloaded = browserCause("browser warmup failed: Inspected target navigated or closed console=[]");
  assert.ok(reloaded.retry && reloaded.harness);
  const midway = browserCause("browser steps 4 failed: exit_code=1 error=Inspected target navigated or closed");
  assert.ok(!midway.retry && !midway.harness, "a reload after warmup is not retried, earlier steps may have written");
  const gone = browserCause("browser steps 12 failed: exit_code=1 error=fetch failed detail={}");
  assert.ok(gone.harness && !gone.retry);
  const threw = browserCause("browser warmup failed: Inspected target navigated or closed console=[\"[zellous boot] TypeError: acct.hides is not a function\"]");
  assert.ok(!threw.retry && !threw.harness, "a page that threw is a page failure, never retried");
  assert.ok(browserCause("browser warmup failed: Inspected target navigated or closed console=[\"[zellous boot] Took longer than 25s\"]").retry);
  assert.ok(!browserCause("browser steps 3 failed: error=evaluation threw: Error: wait not met").harness);
  const line = "evt: browser-reaped root=/config/.gm/browser-identity/github.com_anentrypoint_zellous-discord pid=1863554 runner_pid=3602757 reason=untracked-idle age_s=313";
  const lost = "browser steps 17 failed: exit_code=1 error=fetch failed detail={}";
  const reaped = browserCause(lost, line);
  assert.ok(!reaped.retryReadOnly && !reaped.retry && /pid 3602757/.test(reaped.cause) && /pid 1863554 at age 313 s/.test(reaped.cause));
  assert.ok(browserCause(lost, line.replace("age_s=313", "age_s=120")).retryReadOnly, "a browser reaped young is retried for a read-only run");
  assert.ok(!browserCause(lost, line.replace("zellous-discord", "zellous")).retryReadOnly, "another project's reaped browser is not this run's");
  assert.ok(!browserCause(lost, line.replace("untracked-idle", "reset")).retryReadOnly);
  assert.ok(!browserCause(lost, "evt: browser-closed root=x pid=1").retryReadOnly);
  assert.ok(!browserCause("browser steps 3 failed: error=evaluation threw: Error: wait not met", line).retryReadOnly, "a failed check is not retried because a browser was reaped");
  const swapped = browserCause("browser warmup failed: console=[\"[zellous boot] Uncaught TypeError: Failed to fetch dynamically imported module: https://anentrypoint.github.io/zellous/b/cd16847de45e/js/bridge/modules.js\"]");
  assert.ok(swapped.retryIfRedeployed && !swapped.retry && !swapped.harness);
  assert.ok(!threw.retryIfRedeployed, "another boot error is not a redeploy");
  const at = Date.parse("2026-12-04T23:34:54Z");
  assert.equal(redeployedAround("Fri, 04 Dec 2026 23:28:47 GMT", at), 367);
  assert.equal(redeployedAround("Fri, 04 Dec 2026 23:35:20 GMT", at), -26);
  assert.equal(redeployedAround("Fri, 04 Dec 2026 23:00:00 GMT", at), null);
  assert.equal(redeployedAround(null, at), null);
  const old = browserCause("gm codemode failed: browser session too old to post: 181000ms");
  assert.ok(old.harness && !old.retry && !old.retryReadOnly);
  for (const [message, named] of [["gm codemode failed: browser driver gave no result for the start reset: {\"text\":\"timed out\"}", "no result for the start reset"], ["gm codemode failed: browser driver gave no result for warm0: {}", "no result for warm0"], ["gm MCP tools/call gave no answer in 570000ms", "no answer to tools/call in 570000 ms"]]) {
    const found = browserCause(message);
    assert.ok(found.harness && !found.retry && !found.retryReadOnly && found.cause === "driver not answering: " + named, found.cause);
    judged(found, "not recorded against the live page: " + found.cause, null);
  }
  const refused = browserCause("gm codemode failed: browser start reset failed: profile locked");
  assert.ok(!refused.harness, "a reset the driver answered with an error is not silence");
  const page = browserCause("browser steps 3 failed: exit_code=1 error=evaluation threw: Error: wait not met");
  judged(page, "recorded as a live-page failure: " + page.cause, "witness");
  console.log("BROWSER_CAUSE_SELF_TEST_PASS cases=23");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) selfTest();
