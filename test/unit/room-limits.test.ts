import assert from "node:assert/strict";
import test from "node:test";
import { generateSecretKey, verifyEvent, type Event } from "nostr-tools/pure";
import { voiceLimits, type LimitsInput } from "../../src/voice/limits.js";
import { ROOM_LIMITS_PREFIX, ROOM_LIMITS_REFRESH_MS, RoomLimitsPublisher, roomLimits } from "../../src/voice/room-limits.js";

const input: LimitsInput = { discordTierBitrate: 128000, discordChannelBitrates: { "1": 15500, "2": 64000 }, toDiscordBitrate: 128000, toZellousBitrate: 128000, stereoToDiscord: true, stereoToZellous: true, frameMs: 20, room: null, hub: "idle", otherHubAudio: null, policy: null, forwarding: null };

test("a room is told its own Discord channel limit and nothing about other channels", () => {
  const view = roomLimits(voiceLimits(input), "1") as { discord: Record<string, unknown>; hub: Record<string, unknown> };
  assert.equal(view.discord.channelKbps, 15.5);
  assert.equal(view.discord.camera, false);
  assert.equal(view.hub.bridgeIsHub, true);
  assert.equal(view.hub.audioMaxKbps, 510);
  assert.equal(JSON.stringify(view).includes("64"), false);
  const other = roomLimits(voiceLimits({ ...input, hub: "other" }), "9") as { discord: Record<string, unknown>; hub: Record<string, unknown> };
  assert.equal(other.discord.channelKbps, null);
  assert.equal(other.hub.bridgeIsHub, false);
  assert.equal(other.hub.videoCodecs, null);
});

test("room limits are signed, published on change and refreshed, not on every tick", () => {
  const events: Event[] = [];
  let now = 1000000;
  const publisher = new RoomLimitsPublisher({ publish: (event) => events.push(event) }, generateSecretKey(), "server", () => undefined, () => now);
  const body = roomLimits(voiceLimits(input), "1");
  assert.equal(publisher.offer("room", body), true);
  assert.equal(publisher.offer("room", body), false);
  assert.equal(publisher.offer("room", roomLimits(voiceLimits(input), "2")), true);
  now += ROOM_LIMITS_REFRESH_MS;
  assert.equal(publisher.offer("room", roomLimits(voiceLimits(input), "2")), true);
  assert.equal(events.length, 3);
  assert.ok(events.every((event) => verifyEvent(event) && event.tags[0]?.[1] === ROOM_LIMITS_PREFIX + "room"));
  assert.ok(events[1]!.created_at > events[0]!.created_at);
});
