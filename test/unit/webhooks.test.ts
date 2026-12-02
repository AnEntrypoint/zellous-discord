import test from "node:test";
import assert from "node:assert/strict";
import { webhookUsername, WebhookSender } from "../../src/live/webhooks.js";
import { cleanPicture } from "../../src/live/names.js";

const BOT = "111111111111111111";
const log = { info: () => undefined, warn: () => undefined };

function rig(existing: unknown[] = [], failPost = false) {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const rest = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    calls.push({ method, path, body });
    if (path === "/users/@me") return { id: BOT };
    if (method === "GET" && path.endsWith("/webhooks")) return existing;
    if (method === "POST" && path.endsWith("/webhooks")) return { id: "222222222222222222", token: "T".repeat(68) };
    if (method === "POST" && path.startsWith("/webhooks/")) { if (failPost) throw new Error("Discord REST failed with status 400"); return { id: "333333333333333333" }; }
    throw new Error("unexpected " + method + " " + path);
  };
  return { calls, sender: new WebhookSender(rest, log, () => 1000, 600000) };
}

test("username rules: control characters cleaned, 80 characters, empty and discord or clyde refused", () => {
  assert.equal(webhookUsername("  Ann\u0007  Lee "), "Ann Lee");
  assert.equal(webhookUsername("x".repeat(120))?.length, 80);
  assert.equal(webhookUsername("   "), null);
  assert.equal(webhookUsername("Discord bridge"), "Dis-cord bridge");
  assert.equal(webhookUsername("my CLYDE bot"), "my CL-YDE bot");
  assert.equal(webhookUsername("Everyone"), "Everyone (Zellous)");
  assert.equal(webhookUsername("discord".repeat(20))?.length, 80);
  assert.equal(webhookUsername("antidiscord clyde"), "antidis-cord cl-yde");
});

test("picture rules: https only, bounded, no whitespace", () => {
  assert.equal(cleanPicture("https://cdn.example/a.png"), "https://cdn.example/a.png");
  assert.equal(cleanPicture("http://cdn.example/a.png"), "");
  assert.equal(cleanPicture("javascript:alert(1)"), "");
  assert.equal(cleanPicture("https://cdn.example/a b.png"), "");
  assert.equal(cleanPicture("https://x/" + "a".repeat(600)).length, 610);
  assert.equal(cleanPicture("https://x/" + "a".repeat(2000)), "");
  assert.equal(cleanPicture("https://x/a(b).png"), "");
  assert.equal(cleanPicture("https://x/a\"b.png"), "");
  assert.equal(cleanPicture(5), "");
});

test("a webhook is created once per channel, reused afterwards, and the post carries name, avatar, content and no mentions", async () => {
  const { sender, calls } = rig([]);
  assert.equal(await sender.post("444444444444444444", { username: "Ann", avatarUrl: "https://cdn.example/a.png", content: "@everyone hi" }), "333333333333333333");
  assert.equal(await sender.post("444444444444444444", { username: "Bea", avatarUrl: "", content: "again" }), "333333333333333333");
  assert.equal(calls.filter((call) => call.method === "POST" && call.path.endsWith("/webhooks")).length, 1);
  const posts = calls.filter((call) => call.path.startsWith("/webhooks/"));
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0].body, { content: "@everyone hi", username: "Ann", allowed_mentions: { parse: [] }, avatar_url: "https://cdn.example/a.png" });
  assert.equal((posts[1].body as Record<string, unknown>).avatar_url, undefined);
  assert.ok(posts[0].path.endsWith("?wait=true"));
  assert.equal(sender.ownsWebhook("222222222222222222"), true);
  assert.equal(sender.ownsWebhook("999"), false);
});

test("an existing webhook of the bot is reused and one owned by someone else is not", async () => {
  const mine = { id: "555555555555555555", token: "M".repeat(68), user: { id: BOT }, name: "Zellous bridge" };
  const theirs = { id: "666666666666666666", token: "O".repeat(68), user: { id: "777777777777777777" }, name: "Zellous bridge" };
  const reuse = rig([theirs, mine]);
  await reuse.sender.post("1", { username: "Ann", avatarUrl: "", content: "x" });
  assert.ok(reuse.calls.some((call) => call.path.startsWith("/webhooks/555555555555555555/")));
  assert.ok(!reuse.calls.some((call) => call.method === "POST" && call.path.endsWith("/webhooks")));
  const other = rig([theirs]);
  await other.sender.post("1", { username: "Ann", avatarUrl: "", content: "x" });
  assert.ok(other.calls.some((call) => call.method === "POST" && call.path.endsWith("/webhooks")));
});

test("a failing post returns null for the prefix fallback, blocks the channel for a while and never leaks the token or ids", async () => {
  const warnings: string[] = [];
  let clock = 1000;
  const failing = new WebhookSender(async (method, path) => {
    if (path === "/users/@me") return { id: BOT };
    if (method === "GET") return [];
    if (path.endsWith("/webhooks")) return { id: "222222222222222222", token: "SECRETTOKEN".repeat(6) };
    throw new Error("Discord REST failed with status 403 at " + path);
  }, { info: () => undefined, warn: (message, detail) => warnings.push(message + JSON.stringify(detail)) }, () => clock, 600000);
  assert.equal(await failing.post("1", { username: "Ann", avatarUrl: "", content: "x" }), null);
  assert.equal(failing.failures, 1);
  clock += 1000;
  assert.equal(await failing.post("1", { username: "Ann", avatarUrl: "", content: "x" }), null);
  assert.equal(failing.failures, 1);
  assert.equal(failing.fallbacks, 2);
  const text = warnings.join(" ") + String(failing.lastError);
  assert.ok(!text.includes("SECRETTOKEN"));
  assert.ok(!/[0-9]{17}/.test(text));
  clock += 700000;
  assert.equal(await failing.post("1", { username: "Ann", avatarUrl: "", content: "x" }), null);
  assert.equal(failing.failures, 2);
});

test("one message Discord rejects falls back alone and the channel keeps its webhook", async () => {
  const broken = rig([], true);
  assert.equal(await broken.sender.post("1", { username: "Ann", avatarUrl: "", content: "x" }), null);
  assert.equal(await broken.sender.post("1", { username: "Ann", avatarUrl: "", content: "x" }), null);
  assert.equal(broken.sender.failures, 2);
  assert.equal(broken.sender.mode().mode, "webhook");
  assert.equal(broken.calls.filter((call) => call.path.startsWith("/webhooks/")).length, 2);
});

test("a refused username falls back without calling Discord", async () => {
  const { sender, calls } = rig([]);
  assert.equal(await sender.post("1", { username: " \u0007 ", avatarUrl: "", content: "x" }), null);
  assert.equal(calls.length, 0);
  assert.equal(sender.fallbacks, 1);
});
