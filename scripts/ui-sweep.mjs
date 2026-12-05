import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateSecretKey, finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { notePending, ownPostGone, pendingPath, readPending, sweepMarkers, writePending } from "./lib/ui-sweep.mjs";

const NAMES = ["inference", "warez-and-wonders"];

export async function liveSweepIo(config) {
  const { ownerHex, resolveServerId } = await import("../dist/identity.js");
  const { channelRoot } = await import("../dist/live/source.js");
  const { createDiscordRequest } = await import("./discord-rest.mjs");
  const { queryEach, publishEach } = await import("./lib/relay-each.mjs");
  const { witnessSecret } = await import("./lib/witness-key.mjs");
  const rest = createDiscordRequest(config);
  const all = await rest("GET", "/guilds/" + config.discordGuildId + "/channels");
  const channels = all.filter(function(channel) { return channel.type === 0 && NAMES.includes(channel.name); }).map(function(channel) { return String(channel.id); });
  assert.equal(channels.length, NAMES.length, "witness channels not found");
  const serverId = resolveServerId(config, ownerHex(config));
  return { rest, channels, roots: channels.map(function(id) { return channelRoot(serverId, id); }), queryEach, publishEach, secret: witnessSecret };
}

export async function sweepPending(config, path = pendingPath(config)) {
  const list = readPending(path);
  if (list.length === 0) { console.log("UI_SWEEP nothing pending"); return null; }
  const report = await sweepMarkers(await liveSweepIo(config), config, list);
  writePending(path, list.filter(function(item) { return report.left.includes(item.marker); }));
  console.log("UI_SWEEP pending=" + String(report.markers) + " found=" + String(report.found) + " removed=" + String(report.removed.length) + " unsigned=" + String(report.unsigned) + " discordRemoved=" + String(report.discordRemoved) + " left=" + String(report.left.length));
  for (const [relay, row] of Object.entries(report.relays)) console.log("UI_SWEEP_RELAY " + relay + " removalServed=" + String(row.removalServed) + " originalsStillServed=" + String(row.originalsStillServed) + " " + String(row.answer));
  return report;
}

async function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), "zdb-sweep-"));
  try {
    const path = join(dir, "pending.json");
    const mine = "zdb-ui-inference-11111111-1111-1111-1111-111111111111";
    const unseen = "zdb-ui-warez-22222222-2222-2222-2222-222222222222";
    const now = Date.now();
    notePending(path, mine, now);
    notePending(path, unseen, now - 7200000);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(function() { notePending(path, "hello"); });
    const key = generateSecretKey();
    const post = function(content) { return finalizeEvent({ kind: 42, created_at: 1, tags: [], content }, key); };
    const target = post(mine);
    const other = post("a person wrote " + mine);
    const published = [];
    const deleted = [];
    const config = { nostrRelays: ["wss://a", "wss://b", "wss://c", "wss://d"] };
    const io = {
      roots: ["r"], channels: ["1"],
      secret: function(pubkey) { return pubkey === getPublicKey(key) ? key : null; },
      queryEach: async function(relays, filters) { return Object.fromEntries(relays.map(function(relay) { return [relay, filters.some(function(filter) { return filter.kinds?.[0] === 42; }) ? [target, other] : published.filter(function() { return relay !== "wss://d"; })]; })); },
      publishEach: async function(_config, relays, event) { published.push(event); return Object.fromEntries(relays.map(function(relay) { return [relay, "accepted"]; })); },
      rest: async function(method, url) { if (method === "DELETE") { deleted.push(url); return null; } return [{ id: "9", content: "name: " + mine }, { id: "8", content: "unrelated" }]; }
    };
    const report = await sweepMarkers(io, config, readPending(path), now);
    assert.equal(report.found, 1, "only a post that is exactly a pending marker is taken");
    assert.ok(verifyEvent(published[0]) && published[0].kind === 5);
    assert.deepEqual(published[0].tags.filter(function(tag) { return tag[0] === "e"; }).map(function(tag) { return tag[1]; }), [target.id]);
    assert.deepEqual(report.removed, [mine]);
    assert.deepEqual(report.left, [], "a removed marker and an old marker never seen are dropped");
    assert.deepEqual(deleted, ["/channels/1/messages/9"]);
    const refused = await sweepMarkers({ ...io, secret: function() { return null; } }, config, [{ marker: mine, at: now }], now);
    assert.deepEqual(refused.left, [mine], "a post that cannot be signed stays pending");
    assert.equal(refused.unsigned, 1);
    assert.equal(ownPostGone(refused, mine), false);
    assert.equal(ownPostGone({ ...report, left: [unseen] }, mine), true, "another run's marker that never reached a relay does not fail this run");
    assert.equal(ownPostGone({ ...report, left: [mine] }, mine), false);
    assert.equal(ownPostGone(null, mine), false);
    console.log("UI_SWEEP_SELF_TEST_PASS cases=13");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && process.argv[1].endsWith("ui-sweep.mjs") && !process.argv[1].includes("/lib/")) {
  if (process.argv.includes("--self-test")) await selfTest();
  else {
    const { loadConfigFromEnvFile } = await import("../dist/config.js");
    await sweepPending(loadConfigFromEnvFile());
    process.exit(0);
  }
}
