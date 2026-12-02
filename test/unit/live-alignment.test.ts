import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BRIDGE_RELAYS, BRIDGE_RELAY_QUORUM, CLIENT_DEFAULT_RELAYS, DEVELOPMENT_WIREWEAVE_PIN, LIVE_WIREWEAVE_PIN } from "../../src/config.js";
import { VOICE_FIELDS } from "../../src/contract.js";

test("Stage 5 uses the live Pages pin and four-relay default", () => {
  assert.equal(LIVE_WIREWEAVE_PIN, "35a3c8d5c4502d257cf8042214c2d1c2a3a764ee");
  assert.equal(DEVELOPMENT_WIREWEAVE_PIN, "4508d66ff4cd3fde31959cc8b998810f367be321");
  assert.deepEqual(CLIENT_DEFAULT_RELAYS, ["wss://relay.primal.net", "wss://relay.snort.social", "wss://relay.nostr.net", "wss://nostr.sathoarder.com"]);
  assert.deepEqual(BRIDGE_RELAYS, ["wss://relay.primal.net", "wss://relay.snort.social", "wss://relay.nostr.net", "wss://nostr.sathoarder.com"]);
  assert.equal(BRIDGE_RELAY_QUORUM, 3);
  assert.ok(BRIDGE_RELAYS.filter((relay) => CLIENT_DEFAULT_RELAYS.includes(relay)).length >= 2, "the client must see the bridge through at least two shared relays");
});

test("Stage 5 reconciles every live-pin protocol difference", () => {
  const diff = readFileSync("docs/LIVE_PIN_DIFF.md", "utf8");
  const protocol = readFileSync("docs/PROTOCOL.md", "utf8");
  const changed = ["src/hub-liveness.js","src/lane-analyser.js","src/lane-host.js","src/lane-worker.js","src/modules/voice-thread.js","src/servers.js","src/unread.js","src/vad/clip-filter.js","src/vad/detector.js","src/vad/index.js","src/vad/rnnoise-loader.js","src/vad/stream-tap.js","src/voice-thread-audio.js","src/voice.js"];
  for (const file of changed) assert.ok(diff.includes(file + " reconciled"), "missing reconciliation for " + file);
  for (const field of VOICE_FIELDS) assert.ok(protocol.includes(field), "protocol missing " + field);
  for (const field of ["relay", "streamId", "src", "muteMs", "unmuteMs", "fragment", "clipSpliced", "relayed", "remoteKeys"]) assert.ok(VOICE_FIELDS.includes(field));
});