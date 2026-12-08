import assert from "node:assert/strict";
import { finalizeEvent, SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { policy } from "wireweave";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { bridgeSecretKey, bridgeStateKey, ownerHex, publicKeyHex, resolveServerId } from "../dist/identity.js";
import { BRIDGE_ROLE, MEMBER_PREFIX } from "../dist/live/bridge-role.js";
import { SharedBudget } from "../dist/shared-budget.js";
import { voiceBridgePubkey } from "../dist/voice/zellous.js";

const publish = process.argv.includes("--publish");
const config = loadConfigFromEnvFile();
const serverId = resolveServerId(config, ownerHex(config));
const keys = [publicKeyHex(bridgeStateKey(config)), ...(process.argv.includes("--voice") ? [voiceBridgePubkey(config)] : [])];
const now = Math.floor(Date.now() / 1000);
const unsigned = keys.map(function(key) {
  return { kind: policy.POLICY_KIND, created_at: now, tags: [["d", MEMBER_PREFIX + serverId + ":" + key], ["s", serverId]], content: JSON.stringify({ roles: [BRIDGE_ROLE] }) };
});

if (!publish) {
  for (const event of unsigned) console.log("BRIDGE_ROLE_EVENT " + JSON.stringify({ pubkey: ownerHex(config), ...event }));
  console.log("BRIDGE_ROLE_ASSIGN_DRY_RUN events=" + String(unsigned.length) + " signed=0 published=0; to sign with the server owner key configured on this host and publish: npm run bridge-role:assign -- --publish");
  process.exit(0);
}

assert.ok(config.bridgePrivateKeyHex && publicKeyHex(bridgeSecretKey(config)) === ownerHex(config), "the configured key is not the server owner key");
useWebSocketImplementation(globalThis.WebSocket);
const pool = new SimplePool();
await new SharedBudget(undefined, config.relayIpBudgetPerMinute).acquire(unsigned.length);
let failed = 0;
for (const event of unsigned) {
  const signed = finalizeEvent(event, bridgeSecretKey(config));
  const answers = await Promise.allSettled(pool.publish(config.nostrRelays, signed));
  const accepted = answers.filter(function(answer) { return answer.status === "fulfilled"; }).length;
  console.log("BRIDGE_ROLE_PUBLISHED key=" + signed.tags[0][1].slice(-64, -56) + " accepted=" + String(accepted) + "/" + String(config.nostrRelays.length));
  if (accepted < 3) failed += 1;
}
console.log("BRIDGE_ROLE_ASSIGN_DONE failed=" + String(failed) + "; check with npm run bridge-role:plan");
process.exit(failed ? 1 : 0);
