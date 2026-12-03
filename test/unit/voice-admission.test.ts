import assert from "node:assert/strict";
import test from "node:test";
import { VoiceAdmission, type AdmissionBar } from "../../src/voice/admission.js";
import { VoiceModeration, type BlockReason } from "../../src/voice/moderation.js";
import type { PresenceTransition } from "../../src/voice/presence.js";

const room = { roomId: "zellousroom", channelName: "lounge", discordId: "111111111111111111" };
const join: PresenceTransition = { kind: "join", pubkey: "p", room };
const leave: PresenceTransition = { kind: "leave", pubkey: "p", room };
const tick = () => new Promise((done) => setImmediate(done));

function harness() {
  const state = { reason: null as BlockReason | null };
  const bar: AdmissionBar = { presence: () => undefined, voiceBar: async () => state.reason, voiceBarNow: () => state.reason };
  const seen: string[] = [];
  const admission = new VoiceAdmission(bar, (item) => seen.push(item.kind), () => undefined);
  return { state, seen, admission };
}

test("a barred person is never passed on, and is passed on once the bar lifts", async () => {
  const { state, seen, admission } = harness();
  state.reason = "banned";
  admission.apply(join);
  await tick();
  admission.sweep();
  assert.deepEqual(seen, []);
  assert.equal(admission.held()[0]?.reason, "banned");
  state.reason = null;
  admission.sweep();
  assert.deepEqual(seen, ["join"]);
});

test("a bar arriving while they stay takes them out once; their own leave then adds nothing", async () => {
  const { state, seen, admission } = harness();
  admission.apply(join);
  await tick();
  state.reason = "timed-out";
  admission.sweep();
  admission.sweep();
  admission.apply(leave);
  assert.deepEqual(seen, ["join", "leave"]);
  assert.equal(admission.refused, 1);
});

test("someone who leaves before the relays answer is never announced", async () => {
  const { seen, admission } = harness();
  admission.apply(join);
  admission.apply(leave);
  await tick();
  assert.deepEqual(seen, []);
});

test("an older copy of a join does not move a person's join time back behind a disconnect", () => {
  const serverId = "o".repeat(64) + ":s";
  const rules = new VoiceModeration(serverId, () => true, () => 2000_000);
  rules.ingest({ kind: 30078, pubkey: "o".repeat(64), created_at: 1900, tags: [["d", "zellous-kick:p"], ["s", serverId]], content: "" });
  rules.presence("p", "join", 1950);
  rules.presence("p", "join", 1800);
  assert.equal(rules.removedFrom("p", "lounge"), null);
});
