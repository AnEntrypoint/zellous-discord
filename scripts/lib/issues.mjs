import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

export const REPO = "AnEntrypoint/zellous-discord";
const REFRESH_MS = 6 * 3600 * 1000;
const LOOKUP_MS = 30 * 60 * 1000;

export function realGh(repo = REPO) {
  return function gh(args, input) {
    return execFileSync("gh", [...args, ...(args[0] === "label" || args[0] === "issue" ? ["--repo", repo] : [])], { encoding: "utf8", timeout: 45000, input, env: process.env });
  };
}

export function detailsHash(details) {
  return createHash("sha256").update(JSON.stringify(details)).digest("hex").slice(0, 12);
}

export function renderBody(options, condition, state, now) {
  const lines = ["<!-- zdb-alert kind=" + condition.kind + " hash=" + detailsHash(condition.details) + " updated=" + new Date(now).toISOString() + " -->", "**" + condition.title + "**", "", "Firing since: " + new Date(state.firingSince ?? now).toISOString(), "Last checked: " + new Date(now).toISOString(), ""];
  for (const [key, value] of Object.entries(condition.details)) lines.push("- " + key + ": " + (typeof value === "string" ? value : JSON.stringify(value)));
  lines.push("", "What to do: docs/RUNBOOK.md, section " + condition.runbook + ".", "", "Opened and updated by scripts/alert-issues.mjs, closed automatically after " + String(options.clearChecks) + " clear checks. One open issue per alert kind: it is edited, never duplicated. Comment freely; do not edit this body.");
  return lines.join(String.fromCharCode(10));
}

function ensureLabels(gh, options, kind, state) {
  const key = options.labelPrefix + kind;
  if (state.labelsMade) return;
  for (const [name, color] of [[options.baseLabel, "B60205"], [key, "D93F0B"]]) {
    try { gh(["label", "create", name, "--color", color, "--description", "automated alert"]); } catch (error) { void error; }
  }
  state.labelsMade = true;
}

function openIssues(gh, options, kind) {
  const found = JSON.parse(gh(["issue", "list", "--state", "open", "--label", options.labelPrefix + kind, "--json", "number,title,body", "--limit", "20"]));
  return found.sort(function(a, b) { return a.number - b.number; });
}

export function emptyKindState() {
  return { issue: null, firingSince: null, clearChecks: 0, hash: null, updatedAt: 0, lastLookup: 0, labelsMade: false };
}

export function syncIssue(gh, options, condition, previous, now) {
  const state = { ...emptyKindState(), ...previous };
  const log = [];
  if (condition.firing === null) return { state, action: "unknown", log };
  if (condition.firing) {
    state.clearChecks = 0;
    state.firingSince ??= now;
    const hash = detailsHash(condition.details);
    const stale = now - state.updatedAt >= REFRESH_MS;
    if (state.issue !== null && state.hash === hash && !stale) return { state, action: "unchanged", log };
    ensureLabels(gh, options, condition.kind, state);
    const existing = openIssues(gh, options, condition.kind);
    const body = renderBody(options, condition, state, now);
    const title = options.titlePrefix + condition.title;
    if (existing.length === 0) {
      const url = gh(["issue", "create", "--title", title, "--body", body, "--label", options.baseLabel, "--label", options.labelPrefix + condition.kind]).trim();
      state.issue = Number(/(\d+)$/.exec(url)?.[1]);
      state.hash = hash;
      state.updatedAt = now;
      return { state, action: "created", log: [url] };
    }
    const keep = existing[0];
    for (const extra of existing.slice(1)) { gh(["issue", "close", String(extra.number), "--comment", "Duplicate of #" + String(keep.number) + ": one open issue per alert kind."]); log.push("closed duplicate #" + String(extra.number)); }
    state.issue = keep.number;
    const adopted = Date.parse(/updated=(\S+)/.exec(keep.body ?? "")?.[1] ?? "");
    if (Number.isFinite(adopted) && state.updatedAt === 0) state.updatedAt = adopted;
    const sameHash = new RegExp("hash=" + hash).test(keep.body ?? "");
    if (sameHash && now - state.updatedAt < REFRESH_MS) { state.hash = hash; return { state, action: log.length ? "deduped" : "unchanged", log }; }
    gh(["issue", "edit", String(keep.number), "--title", title, "--body", body]);
    state.hash = hash;
    state.updatedAt = now;
    return { state, action: "updated", log };
  }
  state.firingSince = null;
  if (state.issue === null) {
    if (now - state.lastLookup < LOOKUP_MS) return { state, action: "quiet", log };
    state.lastLookup = now;
    const existing = openIssues(gh, options, condition.kind);
    if (existing.length === 0) return { state, action: "quiet", log };
    state.issue = existing[0].number;
    log.push("adopted open issue #" + String(state.issue));
  }
  state.clearChecks += 1;
  if (state.clearChecks < options.clearChecks) return { state, action: "clearing", log };
  const open = openIssues(gh, options, condition.kind);
  for (const issue of open) gh(["issue", "close", String(issue.number), "--comment", "Cleared at " + new Date(now).toISOString() + " (" + String(options.clearChecks) + " consecutive clear checks)."]);
  const closed = open.map(function(issue) { return issue.number; });
  return { state: { ...emptyKindState(), labelsMade: state.labelsMade, lastLookup: now }, action: "closed", log: [...log, "closed " + JSON.stringify(closed)] };
}
