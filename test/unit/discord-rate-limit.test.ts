import test from "node:test";
import assert from "node:assert/strict";
import { discordFetch, discordRoute, onDiscordRateLimit, type DiscordWait } from "../../src/discord-rest.js";

test("a Discord rate limit wait is reported with its route and length", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return calls === 1 ? new Response(JSON.stringify({ retry_after: 0.02 }), { status: 429 }) : new Response("{}", { status: 200 }); }) as typeof fetch;
  const seen: DiscordWait[] = [];
  onDiscordRateLimit((wait) => seen.push(wait));
  try {
    const response = await discordFetch("t", "GET", "/guilds/1/channels?x=1");
    assert.equal(response.status, 200);
  } finally {
    globalThis.fetch = original;
    onDiscordRateLimit(() => undefined);
  }
  assert.deepEqual(seen, [{ method: "GET", route: "/guilds/1/channels", waitMs: 120, attempt: 1 }]);
});

test("a webhook or interaction token never appears in a reported route", () => {
  assert.equal(discordRoute("/webhooks/12/abcDEF-secret/messages/3?wait=true"), "/webhooks/12/:token/messages/3");
  assert.equal(discordRoute("/interactions/12/abcDEF-secret/callback"), "/interactions/12/:token/callback");
});
