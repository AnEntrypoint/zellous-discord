import assert from "node:assert/strict";
import test from "node:test";
import { bridgedVoiceRooms } from "../../src/voice/room-limits.js";

test("one room limits entry per room name, taken from the real Discord channel", () => {
  const rooms = [{ type: "voice", name: "a", discordId: "1070605940530880562" }, { type: "voice", name: "a", discordId: "discord-room-1070605940530880562" }, { type: "voice", name: "General", discordId: "discord-general-voice" }, { type: "text", name: "t", discordId: "1070605940530880563" }];
  assert.deepEqual(bridgedVoiceRooms(rooms), [{ name: "a", discordId: "1070605940530880562" }]);
});
