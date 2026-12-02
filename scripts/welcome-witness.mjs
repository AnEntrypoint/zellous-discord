import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

function judge(result) {
  assert.ok(result.channels.length > 0, "no bridged text channel was found");
  for (const channel of result.channels) {
    assert.equal(channel.pinned, 1, "channel " + channel.id + " does not hold exactly one pinned welcome");
    assert.equal(channel.recent, channel.recentExpected, "channel " + channel.id + " holds an unpinned or second welcome");
    assert.equal(channel.recorded, channel.pinnedId, "channel " + channel.id + " record does not match its pin");
  }
  assert.equal(result.zellousLeaks, 0, "a welcome or its pin notice crossed to Zellous");
}

const good = { channels: [{ id: "1", pinned: 1, pinnedId: "m", recorded: "m", recent: 1, recentExpected: 1 }], zellousLeaks: 0 };

if (process.argv.includes("--self-test")) {
  judge(good);
  for (const bad of [{ channels: [] }, { channels: [{ ...good.channels[0], pinned: 2 }] }, { channels: [{ ...good.channels[0], recent: 2 }] }, { channels: [{ ...good.channels[0], recorded: "x" }] }, { zellousLeaks: 1 }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("WELCOME_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { SimplePool } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { Ledger } = await import("../dist/ledger.js");
const { channelRoot } = await import("../dist/live/source.js");
const { WELCOME_HEADING } = await import("../dist/live/welcome.js");
const { createDiscordRequest } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const ledgerPath = join(config.bridgeStateDir, "bridge-ledger.jsonl");
const mapped = new Set();
for (const line of readFileSync(ledgerPath, "utf8").split("\n")) { const match = line.match(/"discordId":"(\d{17,20})"/g); for (const found of match ?? []) mapped.add(found.slice(13, -1)); }
void Ledger;
const me = (await rest("GET", "/users/@me")).id;
const channels = (await rest("GET", "/guilds/" + config.discordGuildId + "/channels")).filter((channel) => (channel.type === 0 || channel.type === 5) && mapped.has(channel.id));
const path = join(config.bridgeStateDir, "welcome.json");
const record = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
const mine = (message) => message.author?.id === me && message.content.startsWith(WELCOME_HEADING);
const result = { channels: [], zellousLeaks: 0 };
let since = Math.floor(Date.now() / 1000);
for (const channel of channels) {
  const pins = (await rest("GET", "/channels/" + channel.id + "/pins")).filter(mine);
  const recent = (await rest("GET", "/channels/" + channel.id + "/messages?limit=100")).filter(mine);
  for (const pin of pins) since = Math.min(since, Math.floor(Date.parse(pin.timestamp) / 1000) - 5);
  result.channels.push({ id: channel.id, name: channel.name, pinned: pins.length, pinnedId: pins[0]?.id ?? null, recorded: record[channel.id]?.messageId ?? null, recent: recent.length, recentExpected: recent.some((message) => message.id === pins[0]?.id) ? 1 : 0, posted: pins[0]?.timestamp ?? null });
}
const pool = new SimplePool();
const serverId = resolveServerId(config, ownerHex(config));
for (const channel of channels) {
  const events = await pool.querySync(config.nostrRelays, { kinds: [42], "#e": [channelRoot(serverId, channel.id)], since, limit: 100 }, { maxWait: 8000 });
  const own = result.channels.find((entry) => entry.id === channel.id);
  const postedAt = own.posted ? Math.floor(Date.parse(own.posted) / 1000) : Infinity;
  result.zellousLeaks += events.filter((event) => event.content.includes(WELCOME_HEADING.slice(2, -2)) || (event.content.includes("pinned a message") && Math.abs(event.created_at - postedAt) <= 20)).length;
}
pool.destroy();
console.log("WELCOME_EVIDENCE " + JSON.stringify(result));
judge(result);
console.log("WELCOME_WITNESS_PASS channels=" + result.channels.length + " ids=" + result.channels.map((channel) => channel.id.slice(-4) + ":" + channel.pinnedId.slice(-6)).join(","));
process.exit(0);
