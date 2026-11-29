import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { extractPin, pinnedIn } from "./pin-drift.mjs";

const index = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";

export function branchFor(sha, dryRun) {
  return (dryRun ? "pin-follow-dry-run/" : "pin-follow/") + sha.slice(0, 12);
}

export function decide(input) {
  if (!/^[0-9a-f]{40}$/.test(input.target ?? "")) return { action: "none", reason: "no valid target pin" };
  if (input.target === input.pinned) return { action: "none", reason: "the bridge already pins " + input.target };
  const branch = branchFor(input.target, input.dryRun);
  if (input.openBranches.includes(branch)) return { action: "skip-open", reason: "an open pull request already exists for " + branch, branch };
  return { action: "follow", reason: "follow " + input.pinned + " to " + input.target, branch };
}

export function prTitle(input) {
  const prefix = input.dryRun ? "DRY RUN: " : input.gateOk ? "" : "[needs work] ";
  return prefix + "Follow live Pages wireweave pin " + input.next.slice(0, 7);
}

export function prBody(input) {
  const lines = [];
  if (input.dryRun) lines.push("**Dry run.** The target was simulated (" + input.next + "); this pull request is a throwaway witness of the automation and is closed unmerged.", "");
  lines.push("Live Pages serves wireweave `" + input.next + "`; the bridge pinned `" + input.old + "`.", "", "Compare: https://github.com/AnEntrypoint/wireweave/compare/" + input.old + "..." + input.next, "", "Files changed in wireweave: " + (input.files.length ? input.files.join(", ") : "not listed"), "", "| Gate | Result |", "|---|---|");
  for (const gate of input.gates) lines.push("| " + gate.name + " | " + (gate.ok ? "pass" : "FAIL") + " |");
  for (const gate of input.gates) if (!gate.ok) lines.push("", "<details><summary>" + gate.name + " output (tail)</summary>", "", "```", gate.tail, "```", "", "</details>");
  lines.push("", input.gateOk ? "The offline gate passed on this branch." : "The gate failed: reconcile the protocol difference by hand (docs/LIVE_PIN_DIFF.md, scripts/live-alignment.mjs) before merging.", "", "Not merged automatically. After a human merges it: run `npm run backup:run`, `npm run live:restart` outside a witness window and `npm run window:b` so the service and the witnesses use the new client code.", "", "Hosted CI does not start on pull requests opened with the Actions token, so the gate above is the check that ran.");
  return lines.join(String.fromCharCode(10));
}

function selfTest() {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const must = function(condition, message) { if (!condition) throw new Error(message); };
  must(decide({ target: a, pinned: a, openBranches: [], dryRun: false }).action === "none", "equal pins must do nothing");
  must(decide({ target: "short", pinned: a, openBranches: [], dryRun: false }).action === "none", "an invalid target must do nothing");
  must(decide({ target: b, pinned: a, openBranches: [], dryRun: false }).action === "follow", "drift must follow");
  must(decide({ target: b, pinned: a, openBranches: [branchFor(b, false)], dryRun: false }).action === "skip-open", "an open PR must not be duplicated");
  must(decide({ target: b, pinned: a, openBranches: [branchFor(b, false)], dryRun: true }).action === "follow", "a dry run uses its own branch name");
  must(branchFor(b, true).startsWith("pin-follow-dry-run/") && branchFor(b, false).startsWith("pin-follow/"), "branch names");
  must(prTitle({ next: b, dryRun: false, gateOk: true }) === "Follow live Pages wireweave pin bbbbbbb", "title");
  must(prTitle({ next: b, dryRun: false, gateOk: false }).startsWith("[needs work]"), "failed gate title");
  must(prTitle({ next: b, dryRun: true, gateOk: true }).startsWith("DRY RUN"), "dry run title");
  const body = prBody({ old: a, next: b, files: ["src/chat.js"], gates: [{ name: "window:offline", ok: false, tail: "boom" }], gateOk: false, dryRun: false });
  must(body.includes("Not merged automatically") && body.includes("boom") && body.includes("FAIL") && body.includes("src/chat.js"), "body content");
  console.log("PIN_FOLLOW_PR_SELF_TEST_PASS cases=10");
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: "utf8", timeout: 1500000, maxBuffer: 64 * 1024 * 1024, ...options });
}

function gate(name, command, args) {
  try {
    run(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    return { name, ok: true, tail: "" };
  } catch (error) {
    const text = String(error.stdout ?? "") + String(error.stderr ?? "");
    return { name, ok: false, tail: text.split(String.fromCharCode(10)).slice(-40).join(String.fromCharCode(10)).slice(-3000) };
  }
}

async function main() {
  const dryRun = process.env.DRY_RUN === "true";
  const simulate = (process.env.SIMULATE_SHA ?? "").trim();
  const pinned = pinnedIn(readFileSync("src/config.ts", "utf8"));
  let target = simulate;
  if (!target) {
    const response = await fetch(index, { signal: AbortSignal.timeout(30000), headers: { "cache-control": "no-cache" } });
    if (!response.ok) throw new Error("live Pages index answered " + String(response.status));
    target = extractPin(await response.text()) ?? "";
  }
  const open = JSON.parse(run("gh", ["pr", "list", "--state", "open", "--json", "headRefName"]));
  const verdict = decide({ target, pinned, openBranches: open.map(function(item) { return item.headRefName; }), dryRun });
  console.log("PIN_FOLLOW_PR " + verdict.action + ": " + verdict.reason);
  if (verdict.action !== "follow") return;
  const edit = run("node", ["scripts/pin-follow.mjs", target]);
  const files = (/files=([^ ]*)/.exec(edit)?.[1] ?? "").split(",").filter(Boolean);
  const gates = [gate("build", "npm", ["run", "build"]), gate("window:offline", "npm", ["run", "window:offline"])];
  if (!dryRun) gates.push(gate("live:alignment (online)", "npm", ["run", "live:alignment"]));
  const gateOk = gates.every(function(item) { return item.ok; });
  run("git", ["config", "user.name", "zellous-discord pin-follow"]);
  run("git", ["config", "user.email", "pin-follow@users.noreply.github.com"]);
  run("git", ["checkout", "-b", verdict.branch]);
  run("git", ["add", "-A"]);
  run("git", ["commit", "-m", "Follow live Pages to wireweave " + target.slice(0, 7)]);
  run("git", ["push", "origin", verdict.branch]);
  const label = dryRun ? "pin-follow-dry-run" : "pin-follow";
  try { run("gh", ["label", "create", label, "--color", "1D76DB", "--description", "automated wireweave pin follow"], { stdio: ["ignore", "pipe", "pipe"] }); } catch (error) { console.log("label exists or not creatable: " + String(error.message).split(String.fromCharCode(10))[0]); }
  const bodyPath = "pin-follow-body.md";
  writeFileSync(bodyPath, prBody({ old: pinned, next: target, files, gates, gateOk, dryRun }));
  const args = ["pr", "create", "--base", "main", "--head", verdict.branch, "--title", prTitle({ next: target, dryRun, gateOk }), "--body-file", bodyPath, "--label", label];
  if (dryRun || !gateOk) args.push("--draft");
  console.log("PIN_FOLLOW_PR_CREATED " + run("gh", args).trim() + " gate=" + (gateOk ? "pass" : "FAIL"));
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
