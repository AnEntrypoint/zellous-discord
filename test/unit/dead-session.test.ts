import assert from "node:assert/strict";
import test from "node:test";
import { DeadSessionWatch, REBUILD_GAP_MS, SILENT_AFTER_MS, type WatchedVoice } from "../../src/voice/dead-session.js";

function rig(connectionState: string) {
  let now = 100000;
  const transport = { packetsReceived: 10 };
  const closed: string[] = [];
  const peers = new Map([["a", { pc: { connectionState, dtlsTransports: [transport] } }]]);
  const seen = new Map([["a", { at: now }]]);
  const voice: WatchedVoice = { peers, sfu: { seen }, _closePeer: (key) => { closed.push(key); peers.delete(key); }, _maybeConnect: (key) => { peers.set(key, { pc: { connectionState, dtlsTransports: [{ packetsReceived: 0 }] } }); } };
  const watch = new DeadSessionWatch(() => voice, () => undefined, () => now);
  const run = (ms: number, packets = 0, present = true) => { for (let at = 0; at < ms; at += 1000) { now += 1000; transport.packetsReceived += packets; if (present) seen.set("a", { at: now }); watch.tick(); } };
  return { watch, run, closed };
}

test("a connected peer whose session stopped sending anything while presence continues is rebuilt", () => {
  const { watch, run, closed } = rig("connected");
  run(30000, 5);
  assert.deepEqual(closed, []);
  run(SILENT_AFTER_MS + 2000);
  assert.deepEqual(closed, ["a"]);
  assert.equal(watch.rebuilds, 1);
});

test("a peer with no fresh presence is left to the voice client", () => {
  const { run, closed } = rig("connected");
  run(2000, 5);
  run(13000, 5, false);
  run(60000, 0, false);
  assert.deepEqual(closed, []);
});

test("rebuilds back off while the peer stays dead", () => {
  const { watch, run } = rig("connecting");
  run(120000);
  assert.ok(watch.rebuilds >= 2 && watch.rebuilds <= 6, String(watch.rebuilds));
  assert.ok(REBUILD_GAP_MS > 0);
});
