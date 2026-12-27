import assert from "node:assert/strict";
import test from "node:test";
import { OFFER_ANSWER_MS, OFFER_START_MS, oneRestartAtATime, type RestartingVoice } from "../../src/voice/restart-once.js";

test("a second restart request is dropped while the first offer is being made or awaits its answer", () => {
  let now = 100000;
  let restarts = 0;
  const voice: RestartingVoice = { _restart: () => { restarts += 1; } };
  oneRestartAtATime(voice, () => now);
  const peer = { pc: { signalingState: "stable" } };
  voice._restart!(peer);
  voice._restart!(peer);
  assert.equal(restarts, 1);
  now += OFFER_START_MS;
  peer.pc.signalingState = "have-local-offer";
  voice._restart!(peer);
  assert.equal(restarts, 1);
  peer.pc.signalingState = "stable";
  voice._restart!(peer);
  assert.equal(restarts, 2);
  now += OFFER_ANSWER_MS;
  peer.pc.signalingState = "have-local-offer";
  voice._restart!(peer);
  assert.equal(restarts, 3);
  voice._restart!({ pc: { signalingState: "stable" } });
  assert.equal(restarts, 4);
});
