import test from "node:test";
import assert from "node:assert/strict";
import { guestVoiceState, guestVoiceHandler } from "../../src/guests/voice-state.js";

const member = { nickname: "Nick", avatar: "g1", user: { id: "5", bot: false, username: "u", globalName: "G", avatar: "a1" } };

test("self and server mute and deaf both map to the roster flags and a leave has no channel", () => {
  assert.equal(guestVoiceState({ id: "5", channelId: "c", selfMute: true, member }, null)?.selfMute, true);
  assert.equal(guestVoiceState({ id: "5", channelId: "c", serverMute: true, member }, null)?.selfMute, true);
  assert.equal(guestVoiceState({ id: "5", channelId: "c", serverDeaf: true, member }, null)?.selfDeaf, true);
  const plain = guestVoiceState({ id: "5", channelId: "c", member }, null);
  assert.deepEqual([plain?.selfMute, plain?.selfDeaf], [false, false]);
  const left = guestVoiceState({ id: "5", channelId: null, member }, { id: "5", channelId: "c", member });
  assert.equal(left?.channelId, null);
  assert.equal(left?.userId, "5");
  assert.equal(left?.hint.nick, "Nick");
});

test("bots and states without a user id are ignored", () => {
  assert.equal(guestVoiceState({ id: "5", channelId: "c", member: { ...member, user: { ...member.user, bot: true } } }, null), null);
  assert.equal(guestVoiceState(null, null), null);
  assert.equal(guestVoiceState({ channelId: "c" }, null), null);
});

test("the handler joins with the resolved name and flags and leaves on a null channel", () => {
  const calls: string[] = [];
  const handler = guestVoiceHandler({ join: (channel, info) => calls.push("join " + channel + " " + info.name + " " + String(info.selfMute)), leave: (id) => calls.push("leave " + id) }, () => ({ name: "Resolved", avatarUrl: "" }));
  const joined = guestVoiceState({ id: "5", channelId: "c", selfMute: true, member }, null)!;
  handler(joined);
  handler({ ...joined, channelId: null });
  assert.deepEqual(calls, ["join c Resolved true", "leave 5"]);
});
