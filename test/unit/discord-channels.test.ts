import test from "node:test";
import assert from "node:assert/strict";
import { CHANNEL_LIST_SHARE_MS, forgetGuildChannels, guildChannels } from "../../src/discord-channels.js";
import { channelListReads } from "../../src/discord-rest.js";

async function withDiscord(run: (calls: () => number, fail: (value: boolean) => void) => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  let calls = 0;
  let failing = false;
  globalThis.fetch = (async () => { calls += 1; return failing ? new Response("{}", { status: 403 }) : new Response("[{\"id\":\"1\"}]", { status: 200 }); }) as typeof fetch;
  forgetGuildChannels();
  try { await run(() => calls, (value) => { failing = value; }); } finally { globalThis.fetch = original; forgetGuildChannels(); }
}

test("readers that start together share one channel list read", async () => {
  await withDiscord(async (calls) => {
    const before = channelListReads();
    const found = await Promise.all([guildChannels("token", "42", 1000), guildChannels("token", "42", 1001), guildChannels("token", "42", 1000 + CHANNEL_LIST_SHARE_MS - 1)]);
    assert.equal(calls(), 1);
    assert.equal(channelListReads() - before, 1);
    assert.deepEqual(found[2], [{ id: "1" }]);
  });
});

test("an old, forgotten or failed read is read again", async () => {
  await withDiscord(async (calls, fail) => {
    await guildChannels("token", "42", 1000);
    await guildChannels("token", "42", 1000 + CHANNEL_LIST_SHARE_MS);
    assert.equal(calls(), 2);
    forgetGuildChannels();
    await guildChannels("token", "42", 1000 + CHANNEL_LIST_SHARE_MS);
    assert.equal(calls(), 3);
    await guildChannels("token", "43", 1000 + CHANNEL_LIST_SHARE_MS);
    assert.equal(calls(), 4);
    forgetGuildChannels();
    fail(true);
    await assert.rejects(guildChannels("token", "42", 1000));
    fail(false);
    await guildChannels("token", "42", 1001);
    assert.equal(calls(), 6);
  });
});
