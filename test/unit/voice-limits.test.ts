import assert from "node:assert/strict";
import test from "node:test";
import { voiceLimits, type LimitsInput } from "../../src/voice/limits.js";

const base: LimitsInput = { discordTierBitrate: 128000, discordChannelBitrates: { "1": 15500 }, toDiscordBitrate: 128000, toZellousBitrate: 128000, stereoToDiscord: true, stereoToZellous: true, frameMs: 20, room: "r", policy: null };
type View = { discord: Record<string, unknown>; zellousRoom: Record<string, unknown> };

test("the bridge states that it is one end of a direct mesh and that Discord gets no picture", () => {
  const view = voiceLimits(base) as unknown as View;
  assert.equal(view.discord.guildMaxBitrateKbps, 128);
  assert.deepEqual(view.discord.channelBitrateKbps, { "1": 15.5 });
  assert.equal(view.discord.video, false);
  assert.equal(view.zellousRoom.topology, "direct-mesh");
  assert.equal(view.zellousRoom.video, "not-carried-by-the-bridge");
  assert.equal(view.zellousRoom.acceptsFromZellousMaxKbps, 510);
});

test("a room policy caps what the bridge accepts", () => {
  const capped = voiceLimits({ ...base, policy: { bitrateKbps: 64, stereo: false, fec: true } }) as unknown as View;
  assert.equal(capped.zellousRoom.acceptsFromZellousMaxKbps, 64);
});
