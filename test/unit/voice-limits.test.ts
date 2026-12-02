import assert from "node:assert/strict";
import test from "node:test";
import { capAudioBandwidth, voiceLimits, type LimitsInput } from "../../src/voice/limits.js";

const base: LimitsInput = { discordTierBitrate: 128000, discordChannelBitrates: { "1": 15500 }, toDiscordBitrate: 128000, toZellousBitrate: 128000, stereoToDiscord: true, stereoToZellous: true, frameMs: 20, room: "r", hub: "bridge", otherHubAudio: null, policy: null, forwarding: null };
type View = { discord: Record<string, unknown>; zellousRoom: { acceptsFromZellousMaxKbps: number; audio: Record<string, unknown> | null; camera: Record<string, unknown>; screenShare: Record<string, unknown> } };

test("the bridge states what it forwards as hub and that Discord gets no picture", () => {
  const view = voiceLimits(base) as unknown as View;
  assert.equal(view.discord.guildMaxBitrateKbps, 128);
  assert.deepEqual(view.discord.channelBitrateKbps, { "1": 15.5 });
  assert.equal(view.discord.video, false);
  assert.equal(view.zellousRoom.audio?.maxBitrateKbps, 510);
  assert.equal(view.zellousRoom.camera.reencoded, false);
  assert.equal(view.zellousRoom.screenShare.audio, "mixed-into-the-sender-voice");
  assert.equal((voiceLimits({ ...base, room: null, hub: "idle" }) as unknown as View).zellousRoom.camera.forwarded, true);
});

test("a room policy caps what the bridge accepts, and another hub's limits are not guessed", () => {
  const capped = voiceLimits({ ...base, policy: { bitrateKbps: 64, stereo: false, fec: true } }) as unknown as View;
  assert.equal(capped.zellousRoom.acceptsFromZellousMaxKbps, 64);
  assert.equal(capped.zellousRoom.audio?.source, "room-policy");
  const other = voiceLimits({ ...base, hub: "other", otherHubAudio: { bitrateKbps: 128, stereo: true, source: "hub" } }) as unknown as View;
  assert.equal(other.zellousRoom.audio?.maxBitrateKbps, 128);
  assert.equal(other.zellousRoom.camera.forwarded, null);
});

test("a policy adds a bandwidth ceiling to the audio sections only", () => {
  const sdp = ["v=0", "m=audio 9 x 96", "c=IN IP4 0.0.0.0", "b=AS:500", "a=mid:0", "m=video 9 x 127", "c=IN IP4 0.0.0.0", "a=mid:1"].join("\r\n");
  assert.deepEqual(capAudioBandwidth(sdp, 64).split("\r\n"), ["v=0", "m=audio 9 x 96", "c=IN IP4 0.0.0.0", "b=AS:64", "b=TIAS:64000", "a=mid:0", "m=video 9 x 127", "c=IN IP4 0.0.0.0", "a=mid:1"]);
});
