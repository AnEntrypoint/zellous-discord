import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createCanonicalEvent } from "../../src/canonical.js";
import { loadConfig } from "../../src/config.js";
import { Logger } from "../../src/logger.js";
import { Metrics } from "../../src/observability.js";
import type { DiscordVoicePool } from "../../src/voice/discord.js";
import { VoiceReflection } from "../../src/voice/reflection.js";

class FakeConnection extends EventEmitter {
  state: { status: string } = { status: "ready" };
  receiver = { subscribe: () => new PassThrough() };
  subscribe() { return undefined; }
  destroy() { if (this.state.status === "destroyed") return; this.state = { status: "destroyed" }; this.emit("destroyed"); }
}

interface Internals {
  discordPool: DiscordVoicePool;
  zellousBridge: { state: () => { connected: boolean } };
  started: boolean;
}

const guild = "367741339393327104";
const channel = "1070605940530880562";
const human = "111111111111111111";
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function harness(connect: () => Promise<FakeConnection>) {
  const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: guild, DISCORD_VOICE_TOKENS: "token-a" });
  const lines: string[] = [];
  const metrics = new Metrics();
  const reflection = new VoiceReflection(config, "server", new Logger("debug", (line) => lines.push(line)), () => null, () => null, metrics);
  const internals = reflection as unknown as Internals;
  internals.started = true;
  internals.zellousBridge.state = () => ({ connected: true }) as ReturnType<Internals["zellousBridge"]["state"]>;
  const pool = internals.discordPool as unknown as { connect: () => Promise<FakeConnection>; clients: Map<number, unknown> };
  pool.clients.set(0, { user: { id: "371753800874065920" }, destroy() { return undefined; } });
  pool.connect = connect;
  reflection.joinGraceMs = 250;
  reflection.joinRetryBaseMs = 20;
  const join = () => reflection.ingest(createCanonicalEvent({ schemaVersion: 1, source: "discord", sourceId: human, operation: "voice.join", version: 1, occurredAt: 1, actor: { source: "discord", sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null }, room: null, payload: { voice: { userId: human, guildId: guild, channelId: channel, bot: false } }, suppressionKey: null, tracing: ["discord"] } as never));
  return { reflection, metrics, lines, join };
}

test("a slow Discord voice join reads joining, then broken after the grace, and heals when it lands", async () => {
  const h = harness(async () => { await wait(600); return new FakeConnection(); });
  await h.join();
  await wait(60);
  assert.deepEqual(h.reflection.activity(), { state: "idle", reason: "JOINING", humans: 1, zellousHumans: 0, zellousToDiscord: "NO_ZELLOUS_USER" });
  await wait(300);
  assert.deepEqual(h.reflection.activity(), { state: "broken", reason: "DISCORD_JOIN_STALLED", humans: 1, zellousHumans: 0, zellousToDiscord: "NO_ZELLOUS_USER" });
  await wait(500);
  const healed = h.reflection.activity();
  assert.notEqual(healed.state, "broken");
  assert.equal(healed.humans, 1);
  await h.reflection.stop();
});

test("a join that fails twice is retried with backoff and ends in a session without the human leaving", async () => {
  let calls = 0;
  const h = harness(async () => { calls += 1; if (calls <= 2) throw new Error("voice not ready"); return new FakeConnection(); });
  await h.join();
  await wait(60);
  assert.equal(h.reflection.activity().reason, "JOINING");
  await wait(400);
  assert.ok(calls >= 3, "the join was not retried, calls " + String(calls));
  assert.equal(h.metrics.snapshot()["voice.discord.join_retries"], 2);
  const state = h.reflection.activity();
  assert.notEqual(state.state, "broken");
  assert.equal(h.reflection.sessions().length, 1);
  assert.ok(h.lines.some((line) => line.includes("voice bot join failed")));
  await h.reflection.stop();
});

test("a human who leaves while the join keeps failing cancels the retry", async () => {
  let calls = 0;
  const h = harness(async () => { calls += 1; throw new Error("voice not ready"); });
  await h.join();
  await wait(100);
  const before = calls;
  assert.ok(before >= 1);
  await h.reflection.ingest(createCanonicalEvent({ schemaVersion: 1, source: "discord", sourceId: human, operation: "voice.leave", version: 2, occurredAt: 2, actor: { source: "discord", sourceUserId: "bridge", bridgePubkey: null, displayName: "bridge", avatarUrl: null }, room: null, payload: { voice: { userId: human, guildId: guild, channelId: null, bot: false } }, suppressionKey: null, tracing: ["discord"] } as never));
  await wait(150);
  const afterLeave = calls;
  await wait(300);
  assert.equal(calls, afterLeave, "the retry kept running after the human left");
  assert.deepEqual(h.reflection.activity(), { state: "idle", reason: "NO_HUMANS", humans: 0, zellousHumans: 0, zellousToDiscord: "NO_ZELLOUS_USER" });
  await h.reflection.stop();
});
