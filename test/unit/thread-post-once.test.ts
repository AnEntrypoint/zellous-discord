import assert from "node:assert/strict";
import test from "node:test";
import { discordPostOnce } from "../../src/discord-rest.js";

const BOT = "111111111111111111";
const FORUM = "444444444444444444";
const GUILD = "555555555555555555";

function discord(plan: Array<"created-then-hang" | "created-then-502" | "lost" | "ok">, owner = BOT) {
  const threads: Array<{ id: string; name: string; parent_id: string; owner_id: string }> = [];
  let posts = 0;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: { method?: string; body?: string; signal?: AbortSignal }) => {
    const path = String(input).replace("https://discord.com/api/v10", "");
    if (init?.method === "POST") {
      posts += 1;
      const step = plan.shift() ?? "ok";
      if (step === "lost") throw new TypeError("fetch failed");
      const made = { id: String((BigInt(Date.now() - 1420070400000) << 22n) + BigInt(posts)), name: String(JSON.parse(String(init.body)).name), parent_id: FORUM, owner_id: owner };
      threads.push(made);
      if (step === "created-then-502") return json({}, 502);
      if (step === "created-then-hang") return await new Promise<Response>((_, reject) => { init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted"))); });
      return json(made);
    }
    if (path === "/users/@me") return json({ id: BOT });
    if (path === "/channels/" + FORUM) return json({ id: FORUM, guild_id: GUILD });
    if (path === "/guilds/" + GUILD + "/threads/active") return json({ threads });
    return json({}, 404);
  }) as typeof fetch;
  return { threads, posts: () => posts, restore: () => { globalThis.fetch = original; } };
}

const path = "/channels/" + FORUM + "/threads";
const fast = { timeoutMs: 40, settleMs: 1 };
const body = { name: "a forum post", auto_archive_duration: 10080, message: { content: "words" } };

test("a forum thread whose answer never came is found, not created again", async () => {
  const world = discord(["created-then-hang"]);
  try {
    const result = await discordPostOnce("t", path, body, fast) as { id: string };
    assert.equal(world.threads.length, 1);
    assert.equal(result.id, world.threads[0]!.id);
    assert.equal(world.posts(), 1);
  } finally { world.restore(); }
});

test("a forum thread answered with a server error after it was made is found", async () => {
  const world = discord(["created-then-502"]);
  try {
    await discordPostOnce("t", path, body, fast);
    assert.equal(world.threads.length, 1);
    assert.equal(world.posts(), 1);
  } finally { world.restore(); }
});

test("a forum thread that never reached Discord is created once more", async () => {
  const world = discord(["lost", "ok"]);
  try {
    await discordPostOnce("t", path, body, fast);
    assert.equal(world.threads.length, 1);
    assert.equal(world.posts(), 2);
  } finally { world.restore(); }
});

test("a thread of the same name made by someone else is not taken for ours", async () => {
  const world = discord(["created-then-hang", "ok"], "999999999999999999");
  try {
    await discordPostOnce("t", path, body, fast);
    assert.equal(world.posts(), 2);
  } finally { world.restore(); }
});
