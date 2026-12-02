import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const CHANNEL = "805320534370943016";
const HEALTH = "http://127.0.0.1:8789/health";

function judge(result) {
  assert.ok(result.postedWhileDown, "the test message was not posted while the service was down");
  assert.equal(result.copies, 1, "a message posted during the restart did not reach Zellous exactly once");
  assert.equal(result.beforeCopies, 1, "a message bridged before the restart was published again");
  assert.equal(result.left, 0, "test messages were left behind");
}

if (process.argv.includes("--self-test")) {
  const good = { postedWhileDown: true, copies: 1, beforeCopies: 1, left: 0 };
  judge(good);
  for (const bad of [{ postedWhileDown: false }, { copies: 0 }, { copies: 2 }, { beforeCopies: 2 }, { left: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("RESTART_GAP_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { SimplePool } = await import("nostr-tools");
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
const post = async (content) => (await rest("POST", "/channels/" + CHANNEL + "/messages", { content, allowed_mentions: { parse: [] } })).id;
const posted = [];
const result = { postedWhileDown: false, copies: 0, beforeCopies: 0, left: 0, downMs: 0, arrivedMs: 0 };
try {
  assert.ok(await up(), "the live service is not up");
  posted.push(await post(label + " before restart (test, removed shortly)"));
  await sleep(8000);
  const restart = spawn("npm", ["run", "live:restart"], { stdio: "inherit" });
  const done = new Promise((resolve) => restart.on("exit", resolve));
  const deadline = Date.now() + 60000;
  while (await up()) { assert.ok(Date.now() < deadline, "the service never stopped"); await sleep(150); }
  const downAt = Date.now();
  posted.push(await post(label + " during restart (test, removed shortly)"));
  result.postedWhileDown = !(await up());
  assert.equal(await done, 0, "live restart failed");
  result.downMs = Date.now() - downAt;
  const arrive = Date.now() + 90000;
  while (Date.now() < arrive && (await find(label + " during")).length === 0) await sleep(2000);
  result.arrivedMs = Date.now() - downAt;
  await sleep(12000);
  result.copies = (await find(label + " during")).length;
  result.beforeCopies = (await find(label + " before")).length;
} catch (error) {
  console.error("RESTART_GAP_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
for (const id of posted) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + id).catch(() => undefined);
await sleep(8000);
result.left = (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=20")).filter((item) => item.content.includes(label)).length;
console.log("RESTART_GAP_EVIDENCE " + JSON.stringify(result));
pool.destroy();
if (!process.exitCode) { try { judge(result); console.log("RESTART_GAP_WITNESS_PASS label=" + label); } catch (error) { console.error("RESTART_GAP_WITNESS_FAIL " + error.message); process.exitCode = 1; } }
process.exit(process.exitCode ?? 0);
