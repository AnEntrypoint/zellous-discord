import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";
import { DiscordVoicePool } from "../../src/voice/discord.js";

test("a probe that hits a server error keeps the token usable but unverified and re-probes", async () => {
  const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "token-a" });
  const pool = new DiscordVoicePool(config);
  pool.reprobeMs = 20;
  pool.probeBackoffMs = 1;
  const original = globalThis.fetch;
  const statuses = [503, 503, 503, 503, 200];
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; const status = statuses.shift() ?? 200; return new Response(JSON.stringify({ id: "42" }), { status }); }) as typeof fetch;
  try {
    const first = await pool.probe();
    assert.equal(first.usable, 1);
    assert.equal(pool.unverifiedCount(), 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(pool.unverifiedCount(), 0);
    assert.ok(calls >= 2);
  } finally {
    globalThis.fetch = original;
    await pool.close();
  }
});
