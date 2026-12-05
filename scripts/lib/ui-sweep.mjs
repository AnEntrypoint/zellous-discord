import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { finalizeEvent } from "nostr-tools/pure";
import { witnessSecret } from "./witness-key.mjs";

export const MARKER = /^zdb-ui-[a-z]+-[0-9a-f-]{36}$/;
export const SWEEP_QUORUM = 3;
const KEEP_UNSEEN_MS = 3600000;

export function pendingPath(config) {
  return join(config.bridgeStateDir, "ui-marker-pending.json");
}

export function readPending(path) {
  if (!existsSync(path)) return [];
  const found = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(Array.isArray(found) && found.every(function(item) { return MARKER.test(item.marker); }), "unreadable pending marker file");
  return found;
}

export function writePending(path, list) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(list), { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function notePending(path, marker, at = Date.now()) {
  assert.ok(MARKER.test(marker), "not a witness marker");
  writePending(path, readPending(path).filter(function(item) { return item.marker !== marker; }).concat([{ marker, at }]));
}

export function stillPending(list, removed, seen, now) {
  return list.filter(function(item) {
    if (removed.has(item.marker)) return false;
    return seen.has(item.marker) || now - item.at < KEEP_UNSEEN_MS;
  });
}

export function ownPostGone(report, marker) {
  return Boolean(report) && report.removed.includes(marker) && !report.left.includes(marker) && report.unsigned === 0;
}

export async function sweepMarkers(io, config, list, now = Date.now()) {
  const markers = new Set(list.map(function(item) { return item.marker; }));
  const report = { markers: markers.size, found: 0, relays: {}, unsigned: 0, discordRemoved: 0, removed: [], left: [] };
  if (markers.size === 0) return report;
  const since = Math.floor(Math.min(...list.map(function(item) { return item.at; })) / 1000) - 600;
  const served = await io.queryEach(config.nostrRelays, [{ kinds: [42], "#e": io.roots, since, limit: 500 }]);
  const events = [...new Map(Object.values(served).flat().filter(function(event) { return markers.has(event.content); }).map(function(event) { return [event.id, event]; })).values()];
  report.found = events.length;
  const removed = new Set();
  for (const pubkey of new Set(events.map(function(event) { return event.pubkey; }))) {
    const own = events.filter(function(event) { return event.pubkey === pubkey; });
    const secret = io.secret(pubkey);
    if (!secret) { report.unsigned += own.length; continue; }
    const ids = own.map(function(event) { return event.id; });
    const removal = finalizeEvent({ kind: 5, created_at: Math.floor(now / 1000), tags: ids.map(function(id) { return ["e", id]; }).concat([["k", "42"]]), content: "test post removed" }, secret);
    const answers = await io.publishEach(config, config.nostrRelays, removal);
    const after = await io.queryEach(config.nostrRelays, [{ kinds: [5], authors: [pubkey], "#e": ids }, { ids }]);
    for (const relay of config.nostrRelays) {
      const rows = after[relay] ?? [];
      report.relays[relay] = { answer: answers[relay], removalServed: rows.some(function(event) { return event.id === removal.id; }), originalsStillServed: rows.filter(function(event) { return ids.includes(event.id); }).length };
    }
    if (config.nostrRelays.filter(function(relay) { return report.relays[relay].removalServed; }).length >= SWEEP_QUORUM) for (const event of own) removed.add(event.content);
  }
  for (const channel of io.channels) {
    for (const message of await io.rest("GET", "/channels/" + channel + "/messages?limit=100")) {
      const marker = [...markers].find(function(item) { return String(message.content).includes(item); });
      if (!marker) continue;
      await io.rest("DELETE", "/channels/" + channel + "/messages/" + message.id).then(function() { report.discordRemoved += 1; }, function() {});
    }
  }
  report.removed = [...removed];
  report.left = stillPending(list, removed, new Set(events.map(function(event) { return event.content; })), now).map(function(item) { return item.marker; });
  return report;
}
