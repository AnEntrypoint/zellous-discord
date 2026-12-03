import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { extractPin, judgeMove, pinnedIn } from "./pin-drift.mjs";
import { emptyKindState, realGh, REPO, syncIssue } from "./lib/issues.mjs";

const PAGES = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";
const BACKUP_STALE_SECONDS = 36 * 3600;

function option(name, fallback) {
  const found = process.argv.find(function(item) { return item === "--" + name || item.startsWith("--" + name + "="); });
  if (!found) return fallback;
  return found.includes("=") ? found.slice(name.length + 3) : "true";
}

async function fetchJson(url) {
  return await fetch(url, { signal: AbortSignal.timeout(4000) }).then(function(response) { return response.ok ? response.json() : null; }, function() { return null; });
}

export function healthConditions(health) {
  const alerts = health && Array.isArray(health.alerts) ? health.alerts : null;
  const pick = function(name) { return alerts === null ? null : alerts.includes(name); };
  return [
    { kind: "relays-below-quorum", firing: pick("relays_below_quorum"), title: "Relays below quorum", runbook: "7 and 11", details: { status: health ? health.status : null, relays: health ? health.relays : null } },
    { kind: "relays-at-floor", firing: pick("relays_at_floor"), title: "Fewer than four relays usable", runbook: "11", details: { status: health ? health.status : null, relays: health ? health.relays : null } },
    { kind: "gateway-down", firing: pick("discord_gateway_down"), title: "Discord gateway down", runbook: "11", details: { status: health ? health.status : null, gateway: health ? health.gateway : null } },
    { kind: "slash-commands-unregistered", firing: pick("sb_commands_unregistered"), title: "Slash commands /sb and /radio are not registered on the guild", runbook: "13 and 16", details: { status: health ? health.status : null, registration: health && health.soundboard ? health.soundboard.registration : null } }
  ];
}

export function watchdogCondition(state, lastAlertLine) {
  const open = state && typeof state.circuitOpenAt === "number";
  return { kind: "watchdog-cap", firing: state === null ? null : open, title: "Watchdog restart cap reached: the service is down or not ready and will not be restarted again this hour", runbook: "12", details: { circuitOpenAt: open ? new Date(state.circuitOpenAt).toISOString() : null, capHits: state ? state.capHits : null, restartsInLastHour: state ? (state.restarts ?? []).length : null, lastAlertLine: lastAlertLine ?? null } };
}

export function backupCondition(status, lastRun) {
  const stale = status.ageSeconds < 0 || status.ageSeconds > BACKUP_STALE_SECONDS;
  return { kind: "backup-failed", firing: !status.ok || stale, title: "Backup failed or stale", runbook: "8", details: { lastRunAt: status.at, ageHours: status.ageSeconds < 0 ? null : Math.floor(status.ageSeconds / 3600), lastRunOk: status.ok, error: lastRun && lastRun.error ? lastRun.error : null, staleAfterHours: BACKUP_STALE_SECONDS / 3600 } };
}

export function pinDriftCondition(live, pinned, simulated, move = null) {
  const drifted = live === null || pinned === null ? null : live !== pinned;
  const firing = drifted && move && !move.alert ? null : drifted;
  return { kind: "pin-drift", firing, title: "Live Pages left the wireweave pin", runbook: "9", details: { livePages: live, bridgePin: pinned, simulated: simulated || undefined, move: move ? move.class : undefined, why: move && move.reasons.length ? move.reasons.slice(0, 8) : undefined, fix: "a pin-follow pull request is opened by the pin-follow workflow; or run: npm run pin:follow -- " + String(live) } };
}

async function main() {
  const standalone = option("standalone", "false") === "true";
  const only = option("only", "") ? option("only", "").split(",") : null;
  const dryRun = option("dry-run", "false") === "true";
  const options = { labelPrefix: option("label-prefix", "alert:"), baseLabel: option("base-label", "alert"), titlePrefix: option("title-prefix", "[alert] "), clearChecks: Number(option("clear-checks", "5")) };
  const now = Date.now();
  let config = null;
  if (!standalone) config = (await import("../dist/config.js")).loadConfigFromEnvFile();
  const stateFile = option("state-file", config ? join(config.bridgeStateDir, "alert-issues.json") : "");
  let store = { kinds: {} };
  if (stateFile && existsSync(stateFile)) { try { store = JSON.parse(readFileSync(stateFile, "utf8")); } catch (error) { if (!(error instanceof SyntaxError)) throw error; } }
  const conditions = [];
  if (config) {
    const health = await fetchJson("http://127.0.0.1:" + option("port", String(config.healthPort)) + "/health");
    conditions.push(...healthConditions(health));
    let wd = null;
    const wdPath = option("watchdog-file", join(config.bridgeStateDir, "watchdog.json"));
    if (existsSync(wdPath)) { try { wd = JSON.parse(readFileSync(wdPath, "utf8")); } catch (error) { if (!(error instanceof SyntaxError)) throw error; } } else wd = { circuitOpenAt: null, capHits: 0, restarts: [] };
    let alertLine = null;
    const alertLog = option("alert-log", "/config/logs/zdb-watchdog-alert.log");
    if (existsSync(alertLog)) alertLine = readFileSync(alertLog, "utf8").trim().split(String.fromCharCode(10)).pop() ?? null;
    conditions.push(watchdogCondition(wd, alertLine));
    const backupDir = option("backup-dir", process.env.BACKUP_DIR ?? join(dirname(config.bridgeStateDir), "backups"));
    let lastRun = null;
    if (existsSync(join(backupDir, "last-run.json"))) { try { lastRun = JSON.parse(readFileSync(join(backupDir, "last-run.json"), "utf8")); } catch (error) { if (!(error instanceof SyntaxError)) throw error; } }
    const { backupStatus } = await import("../dist/backup.js");
    conditions.push(backupCondition(backupStatus(backupDir), lastRun));
  }
  if (option("pin-drift", "false") === "true") {
    const simulated = Boolean(process.env.PIN_DRIFT_SIMULATE);
    let live = null;
    if (simulated) live = "0".repeat(40);
    else { const response = await fetch(PAGES, { signal: AbortSignal.timeout(30000), headers: { "cache-control": "no-cache" } }).catch(function() { return null; }); if (response && response.ok) live = extractPin(await response.text()); }
    const pinned = pinnedIn(readFileSync("src/config.ts", "utf8"));
    const move = !simulated && live && pinned && live !== pinned ? await judgeMove(live, pinned) : null;
    conditions.push(pinDriftCondition(live, pinned, simulated, move));
  }
  const selected = conditions.filter(function(condition) { return !only || only.includes(condition.kind); });
  const gh = dryRun ? function(args) { console.log("DRY_RUN gh " + args.slice(0, 3).join(" ")); return args[0] === "issue" && args[1] === "list" ? "[]" : "https://github.com/" + REPO + "/issues/0"; } : realGh(option("repo", REPO));
  const summary = [];
  for (const condition of selected) {
    const result = syncIssue(gh, options, condition, store.kinds[condition.kind], now);
    store.kinds[condition.kind] = result.state;
    summary.push(condition.kind + "=" + (condition.firing === null ? "unknown" : condition.firing ? "firing" : "clear") + ":" + result.action);
    for (const line of result.log) console.log("ALERT_ISSUES " + condition.kind + " " + line);
  }
  if (stateFile && !dryRun) { mkdirSync(dirname(stateFile), { recursive: true }); writeFileSync(stateFile, JSON.stringify(store), { mode: 0o600 }); }
  const interesting = summary.filter(function(item) { return !/:(unchanged|quiet)$/.test(item); });
  if (interesting.length > 0 || dryRun) console.log("ALERT_ISSUES " + new Date(now).toISOString() + " " + summary.join(" "));
}

if (process.argv.includes("--self-test")) {
  const must = function(condition, message) { if (!condition) throw new Error(message); };
  must(emptyKindState().issue === null, "empty state");
  must(healthConditions(null).every(function(item) { return item.firing === null; }), "an unreachable service must be unknown, not clear");
  must(healthConditions({ alerts: ["relays_below_quorum"] }).find(function(item) { return item.kind === "relays-below-quorum"; }).firing === true, "relay alert maps");
  must(healthConditions({ alerts: ["relays_at_floor"] }).find(function(item) { return item.kind === "relays-at-floor"; }).firing === true, "floor alert maps");
  must(healthConditions({ alerts: ["sb_commands_unregistered"] }).find(function(item) { return item.kind === "slash-commands-unregistered"; }).firing === true, "registration alert maps");
  must(healthConditions({ alerts: [] }).every(function(item) { return item.firing === false; }), "no alerts is clear");
  must(watchdogCondition({ circuitOpenAt: 5, capHits: 1, restarts: [1, 2, 3] }, null).firing === true, "open circuit fires");
  must(watchdogCondition({ circuitOpenAt: null, capHits: 0, restarts: [] }, null).firing === false, "closed circuit is clear");
  must(backupCondition({ ok: true, ageSeconds: 100, at: "x" }, null).firing === false, "fresh backup is clear");
  must(backupCondition({ ok: false, ageSeconds: 100, at: "x" }, { error: "boom" }).firing === true, "failed backup fires");
  must(backupCondition({ ok: true, ageSeconds: 40 * 3600, at: "x" }, null).firing === true, "stale backup fires");
  must(backupCondition({ ok: false, ageSeconds: -1, at: null }, null).firing === true, "no backup fires");
  must(pinDriftCondition("a", "a", false).firing === false && pinDriftCondition("a", "b", false).firing === true && pinDriftCondition(null, "b", false).firing === null, "pin drift states");
  must(pinDriftCondition("a", "b", false, { class: "other", alert: false, reasons: [] }).firing === null && pinDriftCondition("a", "b", false, { class: "other", alert: true, reasons: [] }).firing === true && pinDriftCondition("a", "b", false, { class: "protocol", alert: true, reasons: ["wire file src/chat.js"] }).firing === true, "pin drift grace");
  console.log("ALERT_ISSUES_SELF_TEST_PASS cases=12");
} else await main();
