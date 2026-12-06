import assert from "node:assert/strict";
import test from "node:test";
import { AmbiguousWrite, discordFetch, discordPostOnce, snowflakeMs } from "../../src/discord-rest.js";

const BOT = "111111111111111111";
const HOOK = "222222222222222222";

interface Stored { id: string; content: string; webhook_id?: string; author: { id: string } }

function discord(plan: Array<"created-then-hang" | "created-then-502" | "lost" | "ok">) {
  const messages: Stored[] = [];
  let posts = 0;
  let serial = 0;
  const create = (content: string, hook: boolean): Stored => {
    serial += 1;
    const id = String((BigInt(Date.now() - 1420070400000) << 22n) + BigInt(serial));
    const message = { id, content, author: { id: hook ? HOOK : BOT }, ...(hook ? { webhook_id: HOOK } : {}) };
    messages.unshift(message);
    return message;
  };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string; signal?: AbortSignal }) => {
    const url = String(input);
    const path = url.replace("https://discord.com/api/v10", "");
    if (init?.method === "POST") {
      posts += 1;
      const step = plan.shift() ?? "ok";
      const content = String(JSON.parse(String(init.body)).content);
      const hook = path.startsWith("/webhooks/");
      if (step === "lost") throw new TypeError("fetch failed");
      const made = create(content, hook);
      if (step === "created-then-502") return json({}, 502);
      if (step === "created-then-hang") return await new Promise<Response>((_, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted"))); });
      return json(made);
    }
    if (path === "/users/@me") return json({ id: BOT });
    if (/^\/webhooks\/\d+\/[^/]+$/.test(path)) return json({ channel_id: "333333333333333333" });
    if (path.startsWith("/channels/")) return json(messages);
    return json({}, 404);
  }) as typeof fetch;
  return { messages, posts: () => posts, restore: () => { globalThis.fetch = original; } };
}

const channelPath = "/channels/333333333333333333/messages";
const hookPath = "/webhooks/" + HOOK + "/tok?wait=true";
const fast = { timeoutMs: 40, settleMs: 1 };

test("a webhook post whose answer never came is found, not posted again", async () => {
  const world = discord(["created-then-hang"]);
  try {
    const result = await discordPostOnce("t", hookPath, { content: "same words" }, fast) as { id: string };
    assert.equal(world.messages.length, 1);
    assert.equal(result.id, world.messages[0]!.id);
    assert.equal(world.posts(), 1);
  } finally { world.restore(); }
});

test("a bot post answered with a server error after it was made is found, not posted again", async () => {
  const world = discord(["created-then-502"]);
  try {
    await discordPostOnce("t", channelPath, { content: "same words" }, fast);
    assert.equal(world.messages.length, 1);
    assert.equal(world.posts(), 1);
  } finally { world.restore(); }
});

test("a post that never reached Discord is made once more", async () => {
  const world = discord(["lost", "ok"]);
  try {
    await discordPostOnce("t", hookPath, { content: "same words" }, fast);
    assert.equal(world.messages.length, 1);
    assert.equal(world.posts(), 2);
  } finally { world.restore(); }
});

test("a post that cannot be confirmed fails instead of being posted blindly", async () => {
  const world = discord(["lost", "lost", "lost"]);
  try {
    await assert.rejects(discordPostOnce("t", channelPath, { content: "x" }, fast), AmbiguousWrite);
    assert.equal(world.messages.length, 0);
  } finally { world.restore(); }
});

test("an older identical message does not count as the post being confirmed", async () => {
  const world = discord(["lost", "ok"]);
  try {
    world.messages.push({ id: String((BigInt(Date.now() - 1420070400000 - 600000) << 22n)), content: "same words", webhook_id: HOOK, author: { id: HOOK } });
    await discordPostOnce("t", hookPath, { content: "same words" }, fast);
    assert.equal(world.messages.length, 2);
  } finally { world.restore(); }
});

test("without the confirmation the same slow answer posts twice, which is the bug", async () => {
  const world = discord(["created-then-hang", "ok"]);
  try {
    const response = await discordFetch("t", "POST", hookPath, { content: "same words" }, { timeoutMs: 40, backoffMs: 1 });
    assert.ok(response.ok);
    assert.equal(world.messages.length, 2);
  } finally { world.restore(); }
});

test("snowflakes give their time", () => {
  assert.equal(snowflakeMs("1579119730386669618"), 1796561882350);
});
