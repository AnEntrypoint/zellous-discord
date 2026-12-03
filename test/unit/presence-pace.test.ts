import assert from "node:assert/strict";
import test from "node:test";
import { BEAT_TICK_MS, PresencePace, type PacedVoice } from "../../src/voice/presence-pace.js";

function rig() {
  let at = 1000000;
  const sent: number[] = [];
  let changed = () => {};
  const participants = new Map<string, unknown>([["local", {}]]);
  const voice: PacedVoice = { heartbeat: null, participants, actor: { getSnapshot: () => ({ matches: () => true }) }, _publishPresence: async () => { sent.push(at); }, _startHeartbeat() {}, _stopHeartbeat() {}, addEventListener: (_name, listener) => { changed = listener; } };
  const pace = new PresencePace(voice, () => at);
  const run = (ticks: number) => { for (let i = 0; i < ticks; i += 1) { at += BEAT_TICK_MS; pace.tick(); } };
  return { sent, run, participants, change: () => changed() };
}

test("alone in a room the bridge beats every second tick, so it never ages past ten seconds", () => {
  const r = rig();
  r.run(120);
  assert.equal(r.sent.length, 60);
  assert.ok(r.sent.slice(1).every((value, index) => value - r.sent[index] === 10000));
});

test("a newcomer is answered at once and then every tick, and the pace drops again when they leave", () => {
  const r = rig();
  r.run(1);
  r.participants.set("nostr-abc", {});
  r.change();
  assert.equal(r.sent.length, 2);
  r.change();
  assert.equal(r.sent.length, 2);
  r.run(10);
  assert.equal(r.sent.length, 12);
  r.participants.delete("nostr-abc");
  r.change();
  r.run(10);
  assert.equal(r.sent.length, 17);
});
