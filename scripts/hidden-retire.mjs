import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeEvent } from "nostr-tools/pure";
import { requireOwnerKey } from "../dist/identity.js";
import { publicContent } from "../dist/live/reconcile.js";
import { listContext, listedHidden } from "./lib/hidden-list.mjs";
import { publishEach, queryEach } from "./lib/relay-each.mjs";

const apply = process.argv.includes("--apply");

function readBackup(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

async function main() {
  const context = await listContext();
  const { config, owner } = context;
  const key = requireOwnerKey(config);
  const list = context.lists[0];
  const relays = config.nostrRelays;
  const versions = { kinds: [30078], authors: [owner], "#d": [list.d], limit: 500 };
  const before = await queryEach(relays, [versions]);
  const served = Object.values(before).flat();
  const newest = [...served].sort(function(a, b) { return b.created_at - a.created_at; })[0];
  if (!newest) throw new Error("no relay serves the owner list");
  const content = await publicContent(config, newest.content);
  const was = JSON.parse(newest.content).channels.map(function(channel) { return String(channel.id); });
  const now = JSON.parse(content).channels.map(function(channel) { return String(channel.id); });
  const removed = was.filter(function(id) { return !now.includes(id); });
  const snapshotPath = join(config.bridgeStateDir, "snapshot-backup.json");
  const snapshot = readBackup(snapshotPath);
  const cleanup = readBackup(join(config.bridgeStateDir, "cleanup-backup.json"));
  const known = [snapshot.previousEventId, snapshot.publishedEventId, cleanup.previousSnapshotEventId, cleanup.publishedSnapshotEventId, ...(cleanup.relayEventIds ?? []), ...served.map(function(event) { return event.id; })];
  const unchanged = removed.length === 0 && content === newest.content;
  const olderIds = [...new Set(known.filter(function(id) { return id && !(unchanged && id === newest.id); }))].sort();
  console.log("HIDDEN_RETIRE_PLAN newest=" + newest.id + " channels=" + was.length + " publish=" + (unchanged ? "no" : String(now.length)) + " removed=" + (removed.join(",") || "none") + " olderVersionIds=" + olderIds.length);
  if (!apply) { console.log("HIDDEN_RETIRE_DRY_RUN nothing was published; add --apply"); return; }
  let current = newest;
  const report = { at: new Date().toISOString(), removed, deletedIds: olderIds };
  if (!unchanged) {
    current = finalizeEvent({ kind: 30078, created_at: Math.max(Math.floor(Date.now() / 1000), newest.created_at + 2), tags: [["d", list.d]], content }, key);
    writeFileSync(snapshotPath, JSON.stringify({ serverId: context.serverId, previousEventId: newest.id, previousCreatedAt: newest.created_at, previousContent: newest.content, previousTags: newest.tags, publishedEventId: current.id, publishedCreatedAt: current.created_at, publishedContent: content, publishedTags: current.tags }), { mode: 0o600 });
    report.listEventId = current.id;
    report.listAnswers = await publishEach(config, relays, current);
    for (const [relay, answer] of Object.entries(report.listAnswers)) console.log("HIDDEN_RETIRE_LIST " + relay + " " + answer);
  }
  const deletions = [];
  for (let offset = 0; offset < olderIds.length; offset += 100) {
    const tags = olderIds.slice(offset, offset + 100).map(function(id) { return ["e", id]; });
    tags.push(["a", "30078:" + owner + ":" + list.d], ["k", "30078"]);
    deletions.push(finalizeEvent({ kind: 5, created_at: current.created_at - 1, tags, content: "older channel list versions withdrawn" }, key));
  }
  report.deletions = [];
  for (const deletion of deletions) {
    const answers = await publishEach(config, relays, deletion);
    report.deletions.push({ id: deletion.id, answers });
    for (const [relay, answer] of Object.entries(answers)) console.log("HIDDEN_RETIRE_DELETE " + relay + " " + answer);
  }
  let after = await queryEach(relays, [versions]);
  const missing = relays.filter(function(relay) { return after[relay].length === 0; });
  if (missing.length > 0) {
    console.log("HIDDEN_RETIRE_LIST_NOT_SERVED " + missing.join(" ") + " publishing a newer copy after the deletions");
    current = finalizeEvent({ kind: 30078, created_at: Math.max(Math.floor(Date.now() / 1000), current.created_at + 1), tags: current.tags, content: current.content }, key);
    writeFileSync(snapshotPath, JSON.stringify({ ...readBackup(snapshotPath), publishedEventId: current.id, publishedCreatedAt: current.created_at }), { mode: 0o600 });
    report.republished = { id: current.id, answers: await publishEach(config, relays, current) };
    for (const [relay, answer] of Object.entries(report.republished.answers)) console.log("HIDDEN_RETIRE_REPUBLISH " + relay + " " + answer);
    after = await queryEach(relays, [versions]);
  }
  report.after = {};
  for (const relay of relays) {
    const events = after[relay];
    const old = await queryEach([relay], [{ ids: olderIds.slice(0, 500) }]);
    report.after[relay] = { newest: events[0]?.id ?? null, newestNamesHidden: events[0] ? listedHidden(events[0], context.hidden) : [], oldIdsServed: old[relay].length, oldNamingHidden: old[relay].filter(function(event) { return listedHidden(event, context.hidden).length > 0; }).map(function(event) { return event.id.slice(0, 8); }) };
    console.log("HIDDEN_RETIRE_AFTER " + relay + " " + JSON.stringify(report.after[relay]));
  }
  writeFileSync(join(config.bridgeStateDir, "hidden-retire.json"), JSON.stringify(report), { mode: 0o600 });
  console.log("HIDDEN_RETIRE_DONE newest=" + current.id);
}

await main();
