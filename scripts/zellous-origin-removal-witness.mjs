import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();

export function judge(result) {
  assert.ok(result.copy, "the Discord copy of the Zellous message did not arrive");
  assert.ok(result.removal, "deleting the Discord copy did not remove the Zellous message");
  assert.ok(result.signer, "/health names no signer for the bridge");
  assert.equal(result.removal.pubkey, result.signer, "the removal was not signed by the key the bridge reports");
  if (result.signingWith === "role") assert.notEqual(result.removal.pubkey, result.ownerPubkey, "the owner key signed the removal while the Bridge role signs");
  assert.deepEqual(result.removal.targets, [result.zellousId], "the removal names other events");
}

function selfTest() {
  const good = { copy: { id: "c" }, removal: { pubkey: "r", targets: ["z"] }, signer: "r", signingWith: "role", ownerPubkey: "o", zellousId: "z" };
  judge(good);
  const bad = [
    { copy: null },
    { removal: null },
    { signer: null },
    { removal: { pubkey: "o", targets: ["z"] }, signer: "o" },
    { removal: { pubkey: "x", targets: ["z"] } },
    { removal: { pubkey: "r", targets: ["z", "y"] } },
  ];
  for (const change of bad) assert.throws(() => judge({ ...good, ...change }));
  console.log("ZELLOUS_ORIGIN_REMOVAL_WITNESS_SELF_TEST_PASS cases=" + String(bad.length + 1));
}

if (process.argv.includes("--self-test")) {
  selfTest();
  process.exit(0);
}

const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot } = await import("../dist/live/source.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const owner = ownerHex(config);
const serverId = resolveServerId(config, owner);
const root = channelRoot(serverId, CHANNEL);
const label = "zdbtest-" + randomBytes(4).toString("hex");
const key = generateSecretKey();
const pool = new SimplePool();
const startedAt = Math.floor(Date.now() / 1000) - 5;

async function query(filter) {
  const events = await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])]);
  return events.filter((event) => verifyEvent(event));
}

async function until(name, probe, ms = 90000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) { console.log("ZELLOUS_ORIGIN_REMOVAL_OK " + name); return value; }
    if (Date.now() > deadline) throw new Error("timed out waiting for " + name);
    await sleep(2500);
  }
}

async function publish(kind, tags, content) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.some((entry) => entry.status === "fulfilled"), "no relay accepted a test event");
  return event;
}

async function health() {
  const response = await fetch("http://127.0.0.1:8789/health", { signal: AbortSignal.timeout(10000) });
  return response.json();
}

async function run() {
  const report = await health();
  const role = report.bridgeRole ?? {};
  const result = { signingWith: role.signingWith ?? null, signer: role.signerPublicKey ?? null, ownerPubkey: owner, zellousId: null, copy: null, removal: null };
  const zellous = await publish(42, [["e", root, "", "root"]], label + " from zellous");
  result.zellousId = zellous.id;
  const copy = await until("the Discord copy", async () => (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=50")).find((message) => String(message.content ?? "").includes(label)));
  result.copy = { id: copy.id };
  await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + copy.id);
  const removal = await until("the Zellous removal", async () => (await query({ kinds: [5], "#e": [zellous.id], limit: 20 })).find((event) => event.tags.some((tag) => tag[0] === "e" && tag[1] === zellous.id)));
  result.removal = { pubkey: removal.pubkey, targets: removal.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]) };
  judge(result);
  console.log("ZELLOUS_ORIGIN_REMOVAL_WITNESS_PASS signedBy=" + removal.pubkey.slice(0, 8) + " signingWith=" + result.signingWith);
  return { zellousId: zellous.id };
}

let cleanup = null;
try {
  cleanup = await run();
} catch (error) {
  console.error("ZELLOUS_ORIGIN_REMOVAL_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  if (cleanup) await publish(5, [["e", cleanup.zellousId]], "witness cleanup").catch(() => undefined);
  pool.close(config.nostrRelays);
}
