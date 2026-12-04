import assert from "node:assert/strict";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { policy } from "wireweave";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { bridgeSecretKey, bridgeStateKey, ownerHex, publicKeyHex, resolveServerId } from "../dist/identity.js";
import { readListedState } from "../dist/live/bridge-list.js";
import { planBridgeRole, renderPlan } from "../dist/live/bridge-role-plan.js";
import { voiceBridgePubkey } from "../dist/voice/zellous.js";
import { discordIdOf } from "../dist/live/carry.js";

async function read(pool, relays, filters) {
  const found = await Promise.all(filters.map(function(filter) { return pool.querySync(relays, filter, { maxWait: 8000 }); }));
  return [...new Map(found.flat().map(function(event) { return [event.id, event]; })).values()];
}

const config = loadConfigFromEnvFile();
const serverId = resolveServerId(config, ownerHex(config));
useWebSocketImplementation(globalThis.WebSocket);
const pool = new SimplePool();
const first = await read(pool, config.nostrRelays, policy.filters({ server: serverId }));
const events = await read(pool, config.nostrRelays, policy.filters({ server: serverId, state: policy.resolve({ events: first, server: serverId, verify: verifyEvent }) }));
const listed = await readListedState(config, serverId);
const voiceRooms = listed.channels.filter(function(entry) { return entry.type === "voice" && discordIdOf(entry.id); }).map(function(entry) { return { name: String(entry.name), channelId: "room-" + discordIdOf(entry.id) }; });
const configured = config.bridgePrivateKeyHex ? publicKeyHex(bridgeSecretKey(config)) : null;
const plan = planBridgeRole({ events: [...first, ...events], serverId, statePubkey: publicKeyHex(bridgeStateKey(config)), voicePubkey: voiceBridgePubkey(config), voiceRooms, ownerKeyPresent: configured === ownerHex(config) });
assert.ok(first.length > 0, "no relay returned any policy event, so a plan would be guesswork");
console.log(process.argv.includes("--json") ? JSON.stringify(plan) : renderPlan(plan));
console.log("BRIDGE_ROLE_PLAN_DONE policyEvents=" + String(new Set([...first, ...events].map(function(event) { return event.id; })).size) + " voiceRooms=" + String(voiceRooms.length));
process.exit(0);
