import test from "node:test";
import assert from "node:assert/strict";
import { classifyVoice, healthStatus, zellousPath, type ActivitySample } from "../../src/voice/activity.js";

const now = 1_000_000;
const ready = { connection: "ready", humanCount: 1 };

function samples(deltas: { dp?: number; df?: number; zp?: number; zf?: number }): ActivitySample[] {
  return [
    { at: now - 25000, discordPackets: 0, discordFrames: 0, zellousPackets: 0, zellousFrames: 0 },
    { at: now, discordPackets: deltas.dp ?? 0, discordFrames: deltas.df ?? 0, zellousPackets: deltas.zp ?? 0, zellousFrames: deltas.zf ?? 0 }
  ];
}

const base = { poolState: "ready", sessions: [ready], bridgeConnected: true, now };

test("no humans is idle, not broken, even with no bridge room or samples", () => {
  assert.deepEqual(classifyVoice({ ...base, sessions: [], bridgeConnected: false, samples: [] }), { state: "idle", reason: "NO_HUMANS", humans: 0 });
});

test("an absent or unusable pool is unavailable", () => {
  assert.equal(classifyVoice({ ...base, poolState: "absent", samples: [] }).state, "unavailable");
  assert.equal(classifyVoice({ ...base, poolState: "unusable", samples: [] }).reason, "VOICE_TOKENS_UNUSABLE");
});

test("humans present with a dropped Discord connection or no Zellous bridge room is broken", () => {
  assert.equal(classifyVoice({ ...base, sessions: [{ connection: "signalling", humanCount: 2 }], samples: [] }).reason, "DISCORD_CONNECTION_DOWN");
  assert.equal(classifyVoice({ ...base, bridgeConnected: false, samples: [] }).reason, "ZELLOUS_BRIDGE_ABSENT");
});

test("humans present with no packets is idle for no speech, and too little history is observing", () => {
  assert.equal(classifyVoice({ ...base, samples: samples({}) }).reason, "NO_SPEECH");
  assert.equal(classifyVoice({ ...base, samples: [] }).reason, "OBSERVING");
  assert.equal(classifyVoice({ ...base, samples: [{ at: now - 3000, discordPackets: 0, discordFrames: 0, zellousPackets: 0, zellousFrames: 0 }, { at: now, discordPackets: 500, discordFrames: 0, zellousPackets: 0, zellousFrames: 0 }] }).reason, "OBSERVING");
});

test("packets arriving while frames do not leave is broken in that direction; matching flow is active", () => {
  assert.equal(classifyVoice({ ...base, samples: samples({ dp: 500, df: 0 }) }).reason, "DISCORD_TO_ZELLOUS_STALLED");
  assert.equal(classifyVoice({ ...base, samples: samples({ zp: 400, zf: 10 }) }).reason, "ZELLOUS_TO_DISCORD_STALLED");
  assert.deepEqual(classifyVoice({ ...base, samples: samples({ dp: 500, df: 480 }) }), { state: "active", reason: "FRAMES_FLOWING", humans: 1 });
  assert.equal(classifyVoice({ ...base, samples: samples({ dp: 20, df: 0 }) }).state, "active");
});

test("status separates idle voice from broken voice and never hides other degradation", () => {
  const idle = { state: "idle" as const, reason: "NO_HUMANS", humans: 0 };
  const broken = { state: "broken" as const, reason: "DISCORD_CONNECTION_DOWN", humans: 1 };
  const voice = ["per-user-voice-reflection"];
  assert.equal(healthStatus([], idle, false), "ok");
  assert.equal(healthStatus(voice, idle, false), "degraded-idle");
  assert.equal(healthStatus(voice, broken, false), "degraded");
  assert.equal(healthStatus(voice, { ...idle, state: "active" }, false), "degraded");
  assert.equal(healthStatus(voice, { ...idle, state: "unavailable" }, false), "degraded");
  assert.equal(healthStatus([...voice, "message-content"], idle, false), "degraded");
  assert.equal(healthStatus(voice, idle, true), "stopping");
});

test("a human whose bot has not joined yet reads joining, then broken after the grace; an absent pool still wins", () => {
  const pending = { poolState: "ready", sessions: [], bridgeConnected: true, samples: [], now, pendingHumans: 2, joinGraceMs: 20000 };
  assert.deepEqual(classifyVoice({ ...pending, pendingForMs: 5000 }), { state: "idle", reason: "JOINING", humans: 2 });
  assert.deepEqual(classifyVoice({ ...pending, pendingForMs: 25000 }), { state: "broken", reason: "DISCORD_JOIN_STALLED", humans: 2 });
  assert.equal(classifyVoice({ ...pending, pendingForMs: 25000, poolState: "absent" }).state, "unavailable");
  assert.equal(classifyVoice({ ...pending, pendingHumans: 0, pendingForMs: 0 }).reason, "NO_HUMANS");
});

test("nobody on the Zellous side reads differently from a dead Zellous to Discord path", () => {
  assert.equal(zellousPath(0, 0, samples({ dp: 500, df: 480 }), now), "NO_ZELLOUS_USER");
  assert.equal(zellousPath(1, 0, samples({}), now), "ZELLOUS_PEER_NOT_CONNECTED");
  assert.equal(zellousPath(1, 1, [], now), "OBSERVING");
  assert.equal(zellousPath(1, 1, samples({}), now), "ZELLOUS_NO_PACKETS");
  assert.equal(zellousPath(1, 1, samples({ zp: 400, zf: 10 }), now), "ZELLOUS_TO_DISCORD_STALLED");
  assert.equal(zellousPath(1, 1, samples({ zp: 400, zf: 390 }), now), "FLOWING");
});
