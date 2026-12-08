import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const HEALTH = "http://127.0.0.1:8789/health";

function judge(result) {
  assert.ok(result.postedWhileDown, "the test message was not posted while the service was down");
  assert.equal(result.copies, 1, "a message posted during the restart did not reach Zellous exactly once");
  assert.equal(result.beforeCopies, 1, "a message bridged before the restart was published again");
  assert.ok(result.doneWhileDown, "the changes were not all made while the service was down");
  for (const name of ["edit", "delete", "reactionAdded", "reactionRemoved", "zellousReaction", "zellousDelete"]) assert.ok(result[name], "a change made during the restart did not cross: " + name);
  assert.equal(result.left, 0, "test messages were left behind");
}

if (process.argv.includes("--self-test")) {
  const good = { postedWhileDown: true, doneWhileDown: true, copies: 1, beforeCopies: 1, edit: true, delete: true, reactionAdded: true, reactionRemoved: true, zellousReaction: true, zellousDelete: true, left: 0 };
  judge(good);
  for (const bad of [{ postedWhileDown: false }, { copies: 0 }, { copies: 2 }, { edit: false }, { delete: false }, { reactionRemoved: false }, { zellousDelete: false }, { doneWhileDown: false }, { beforeCopies: 2 }, { left: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("RESTART_GAP_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { SimplePool } = await import("nostr-tools");
const { finalizeEvent, generateSecretKey } = await import("nostr-tools/pure");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot } = await import("../dist/live/source.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const serverId = resolveServerId(config, ownerHex(config));
const label = "zdbtest-" + randomBytes(4).toString("hex");
const startedAt = Math.floor(Date.now() / 1000) - 5;
const pool = new SimplePool();
const find = async (text) => (await pool.querySync(config.nostrRelays, { kinds: [42], "#e": [channelRoot(serverId, CHANNEL)], since: startedAt, limit: 100 }, { maxWait: 8000 })).filter((event) => event.content.includes(text));
const up = async () => { try { return (await fetch(HEALTH, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; } };
const query = async (filter) => await pool.querySync(config.nostrRelays, filter, { maxWait: 6000 });
const key = generateSecretKey();
const mine = [];
const publish = async (kind, tags, content) => { const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key); await acquireRelayBudget(config, 1); await Promise.any(pool.publish(config.nostrRelays, event)); if (kind !== 5) mine.push(event.id); return event; };
const until = async (name, probe, ms = 90000) => { const deadline = Date.now() + ms; for (;;) { const value = await probe(); if (value) return value; if (Date.now() > deadline) { console.error("RESTART_GAP_MISSING " + name); return null; } await sleep(2000); } };
const react = (id, emoji, method) => rest(method, "/channels/" + CHANNEL + "/messages/" + id + "/reactions/" + encodeURIComponent(emoji) + "/@me");
const recent = async () => await rest("GET", "/channels/" + CHANNEL + "/messages?limit=30");
const post = async (content) => (await rest("POST", "/channels/" + CHANNEL + "/messages", { content, allowed_mentions: { parse: [] } })).id;
const posted = [];
const result = { postedWhileDown: false, doneWhileDown: false, copies: 0, beforeCopies: 0, edit: false, delete: false, reactionAdded: false, reactionRemoved: false, zellousReaction: false, zellousDelete: false, left: 0, downMs: 0, arrivedMs: 0 };
try {
  assert.ok(await up(), "the live service is not up");
  posted.push(await post(label + " before restart (test, removed shortly)"));
  const toEdit = await post(label + " edit me (test, removed shortly)");
  const toDelete = await post(label + " delete me (test, removed shortly)");
  const toReact = await post(label + " react to me (test, removed shortly)");
  posted.push(toEdit, toDelete, toReact);
  await react(toReact, "🎉", "PUT");
  const root = channelRoot(serverId, CHANNEL);
  const first = await publish(42, [["e", root, "", "root"]], label + " zellous keep");
  const second = await publish(42, [["e", root, "", "root"]], label + " zellous drop");
  const deleted = await until("bridged before", async () => (await find(label + " delete me"))[0]);
  const reacted = await until("bridged before", async () => (await find(label + " react to me"))[0]);
  const party = await until("reaction before", async () => (await query({ kinds: [7], "#e": [reacted.id] })).find((event) => event.content === "🎉"));
  const kept = await until("zellous before", async () => (await recent()).find((item) => item.content.includes(label + " zellous keep")));
  await until("zellous before", async () => (await recent()).find((item) => item.content.includes(label + " zellous drop")));
  await sleep(8000);
  const restart = spawn("npm", ["run", "live:restart"], { stdio: "inherit" });
  const done = new Promise((resolve) => restart.on("exit", resolve));
  const deadline = Date.now() + 60000;
  while (await up()) { assert.ok(Date.now() < deadline, "the service never stopped"); await sleep(150); }
  const downAt = Date.now();
  posted.push(await post(label + " during restart (test, removed shortly)"));
  result.postedWhileDown = !(await up());
  await rest("PATCH", "/channels/" + CHANNEL + "/messages/" + toEdit, { content: label + " edited while down", allowed_mentions: { parse: [] } });
  await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + toDelete);
  await react(toReact, "🎉", "DELETE");
  await react(toReact, "🔥", "PUT");
  result.doneWhileDown = !(await up());
  await publish(7, [["e", first.id], ["k", "42"], ["p", first.pubkey]], "🚀");
  await publish(5, [["e", second.id]], "deleted");
  assert.equal(await done, 0, "live restart failed");
  result.downMs = Date.now() - downAt;
  const arrive = Date.now() + 90000;
  while (Date.now() < arrive && (await find(label + " during")).length === 0) await sleep(2000);
  result.arrivedMs = Date.now() - downAt;
  result.edit = Boolean(await until("edit", async () => (await find(label + " edited while down"))[0]));
  result.delete = Boolean(await until("delete", async () => (await query({ kinds: [5], "#e": [deleted.id] })).length));
  result.reactionAdded = Boolean(await until("reaction added", async () => (await query({ kinds: [7], "#e": [reacted.id] })).some((event) => event.content === "🔥")));
  result.reactionRemoved = Boolean(await until("reaction removed", async () => (await query({ kinds: [5], "#e": [party.id] })).length));
  result.zellousReaction = Boolean(await until("zellous reaction", async () => (await rest("GET", "/channels/" + CHANNEL + "/messages/" + kept.id)).reactions?.some((entry) => entry.emoji.name === "🚀")));
  result.zellousDelete = Boolean(await until("zellous delete", async () => !(await recent()).some((item) => item.content.includes(label + " zellous drop"))));
  await sleep(12000);
  result.copies = (await find(label + " during")).length;
  result.beforeCopies = (await find(label + " before")).length;
} catch (error) {
  console.error("RESTART_GAP_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
for (const id of mine) await publish(5, [["e", id]], "deleted").catch(() => undefined);
for (const id of posted) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + id).catch(() => undefined);
await sleep(8000);
result.left = (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=20")).filter((item) => item.content.includes(label)).length;
console.log("RESTART_GAP_EVIDENCE " + JSON.stringify(result));
pool.destroy();
if (!process.exitCode) { try { judge(result); console.log("RESTART_GAP_WITNESS_PASS label=" + label); } catch (error) { console.error("RESTART_GAP_WITNESS_FAIL " + error.message); process.exitCode = 1; } }
process.exit(process.exitCode ?? 0);
