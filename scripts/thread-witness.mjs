import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const CHANNEL = "805320534370943016";

function judge(result) {
  assert.ok(result.parentSeen, "the control message in the channel never reached Zellous, so silence proves nothing");
  assert.equal(result.threadEvents, 0, "a message typed inside a thread was published to the relays");
  assert.equal(result.left, 0, "test messages were left behind");
}

if (process.argv.includes("--self-test")) {
  const good = { parentSeen: true, threadEvents: 0, left: 0 };
  judge(good);
  for (const bad of [{ parentSeen: false }, { threadEvents: 1 }, { left: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("THREAD_WITNESS_SELF_TEST_PASS");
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
const find = async (channel, text) => (await pool.querySync(config.nostrRelays, { kinds: [42], "#e": [channelRoot(serverId, channel)], since: startedAt, limit: 100 }, { maxWait: 8000 })).filter((event) => event.content.includes(text));
const result = { parentSeen: false, threadEvents: 0, left: 0 };
let parent = "";
let thread = "";
let inside = "";
try {
  parent = (await rest("POST", "/channels/" + CHANNEL + "/messages", { content: label + " channel (test, removed in a minute)", allowed_mentions: { parse: [] } })).id;
  thread = (await rest("POST", "/channels/" + CHANNEL + "/messages/" + parent + "/threads", { name: label, auto_archive_duration: 60 })).id;
  await sleep(2000);
  inside = (await rest("POST", "/channels/" + thread + "/messages", { content: label + " inside the thread", allowed_mentions: { parse: [] } })).id;
  await sleep(25000);
  result.parentSeen = (await find(CHANNEL, label + " channel")).length > 0;
  result.threadEvents = (await find(thread, label + " inside")).length;
} catch (error) {
  console.error("THREAD_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
}
if (inside) { await rest("DELETE", "/channels/" + thread + "/messages/" + inside).catch(() => undefined); await sleep(5000); }
if (thread) await rest("DELETE", "/channels/" + thread).catch(() => undefined);
if (parent) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + parent).catch(() => undefined);
await sleep(8000);
const recent = await rest("GET", "/channels/" + CHANNEL + "/messages?limit=20");
for (const notice of recent.filter((item) => item.type === 18 && item.content.includes(label))) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + notice.id).catch(() => undefined);
result.left = (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=20")).filter((item) => item.content.includes(label)).length;
console.log("THREAD_EVIDENCE " + JSON.stringify(result));
pool.destroy();
if (!process.exitCode) { judge(result); console.log("THREAD_WITNESS_PASS label=" + label); }
process.exit(process.exitCode ?? 0);
