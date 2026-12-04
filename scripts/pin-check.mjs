import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pinnedIn } from "./pin-drift.mjs";
import { followRefusal } from "./lib/follow-cadence.mjs";
import { FOLLOW_RECORD, packageDigest } from "./lib/follow-record.mjs";
import { packageFiles } from "./lib/wireweave-graph.mjs";

export const FOLLOW_FILES = /^(src\/config\.ts|scripts\/(config-check|live-alignment|spec-alignment)\.mjs|test\/unit\/live-alignment\.test\.ts|docs\/[A-Za-z0-9_./-]+\.md|package\.json|package-lock\.json)$/;
const PINNED_ONLY = ["src/config.ts", "package.json"];

export function refusals({ record, pin, basePin, changed, base, head, digest }) {
  const problems = [];
  if (!record) return ["no follow record: run npm run pin:follow first"];
  if (record.choice !== "cheap") problems.push("the follow needs a full window: " + (record.reasons ?? []).join("; "));
  if (record.to !== pin) problems.push("the follow record is for " + record.to + ", the tree pins " + pin);
  if (record.from !== basePin) problems.push("the follow record starts at " + record.from + ", origin/main pins " + basePin);
  if (record.digest !== digest) problems.push("the installed wireweave differs from the one the choice was made on");
  for (const name of changed) if (!FOLLOW_FILES.test(name)) problems.push("the push changes " + name + ", which a pin follow does not");
  for (const name of PINNED_ONLY) if (base[name].split(record.from).join(record.to) !== head[name]) problems.push(name + " changes more than the pin");
  return problems;
}

export function healthProblems(health) {
  const problems = [];
  if (!["ok", "degraded-idle", "degraded"].includes(health.status)) problems.push("health status " + health.status);
  if (!health.gateway?.ready) problems.push("the Discord gateway is not ready");
  if ((health.relays?.connected?.length ?? 0) < (health.relays?.quorum ?? Infinity)) problems.push("relays below quorum");
  return problems;
}

function selfTest() {
  const record = { from: "a", to: "b", choice: "cheap", digest: "d" };
  const good = { record, pin: "b", basePin: "a", changed: ["src/config.ts", "docs/PROTOCOL.md"], base: { "src/config.ts": "p=a", "package.json": "w#a" }, head: { "src/config.ts": "p=b", "package.json": "w#b" }, digest: "d" };
  assert.deepEqual(refusals(good), []);
  for (const bad of [{ record: null }, { record: { ...record, choice: "full" } }, { pin: "c" }, { basePin: "c" }, { digest: "e" }, { changed: ["src/service.ts"] }, { head: { "src/config.ts": "p=b;x", "package.json": "w#b" } }]) assert.ok(refusals({ ...good, ...bad }).length > 0, JSON.stringify(bad));
  assert.deepEqual(healthProblems({ status: "degraded-idle", gateway: { ready: true }, relays: { connected: [1, 2, 3], quorum: 3 } }), []);
  assert.equal(healthProblems({ status: "stopping", gateway: { ready: false }, relays: { connected: [], quorum: 3 } }).length, 3);
  const hour = 3600000;
  const base = { target: "b", live: "b", lastFollowMs: 10 * hour, now: 11 * hour, moveClass: "protocol", anyway: false };
  assert.equal(followRefusal(base), "");
  assert.match(followRefusal({ ...base, now: 10.5 * hour }), /follow again after/);
  assert.equal(followRefusal({ ...base, now: 10.5 * hour, moveClass: "format" }), "");
  assert.match(followRefusal({ ...base, target: "a" }), /newest pin/);
  assert.equal(followRefusal({ ...base, target: "a", anyway: true }), "");
  console.log("PIN_CHECK_SELF_TEST_OK");
}

async function main() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  const run = (...args) => execFileSync("npm", ["run", ...args], { stdio: "inherit" });
  assert.equal(git("status", "--porcelain").trim(), "", "commit the follow first");
  let record = null;
  try { record = JSON.parse(readFileSync(FOLLOW_RECORD, "utf8")); } catch { record = null; }
  const base = Object.fromEntries(PINNED_ONLY.map((name) => [name, git("show", "origin/main:" + name)]));
  const head = Object.fromEntries(PINNED_ONLY.map((name) => [name, readFileSync(name, "utf8")]));
  const problems = refusals({ record, pin: pinnedIn(head["src/config.ts"]), basePin: pinnedIn(base["src/config.ts"]), changed: git("diff", "--name-only", "origin/main", "HEAD").split("\n").filter(Boolean), base, head, digest: packageDigest(packageFiles("node_modules/wireweave")) });
  assert.deepEqual(problems, [], "PIN_CHECK_REFUSED " + problems.join("; "));
  for (const script of ["typecheck", "build", "graph:check", "unit", "live:alignment", "spec:alignment", "secret:scan", "pin:drift"]) run(script);
  const { loadConfigFromEnvFile } = await import("../dist/config.js");
  const response = await fetch("http://127.0.0.1:" + loadConfigFromEnvFile().healthPort + "/health", { signal: AbortSignal.timeout(10000) });
  const health = await response.json();
  assert.deepEqual(healthProblems(health), [], "PIN_CHECK_HEALTH " + healthProblems(health).join("; "));
  console.log("PIN_CHECK_PASS from=" + record.from + " to=" + record.to + " changed=" + record.changed.join(",") + " health=" + health.status + " restart=no");
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
