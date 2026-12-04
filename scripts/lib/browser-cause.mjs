import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const RELOADED = /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/;
const GONE = /error=fetch failed|Connection refused \(os error 111\)|gm MCP server exited|gm MCP \S+ gave no answer/;
const BOOT_ERROR = /\[zellous boot\] (?!Took longer than)/;

export function browserCause(message) {
  const text = String(message);
  if (BOOT_ERROR.test(text)) return { cause: "the live page threw while booting", harness: false, retry: false };
  if (text.includes("browser warmup failed") && RELOADED.test(text)) return { cause: "the page reloaded itself during warmup, which zellous boot.js does once when boot takes over 25 s", harness: true, retry: true };
  if (GONE.test(text)) return { cause: "the browser or its driver went away mid-run", harness: true, retry: false };
  return { cause: "the witness failed against the live page", harness: false, retry: false };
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
  console.log("BROWSER_CAUSE_SELF_TEST_PASS cases=6");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) selfTest();
