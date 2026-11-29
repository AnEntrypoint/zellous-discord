import assert from "node:assert/strict";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { BRIDGE_RELAY_QUORUM, loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { dtag } from "../dist/nostr.js";

const quorum = BRIDGE_RELAY_QUORUM;

export function judge(rows, relayCount) {
  const failures = [];
  const warnings = [];
  for (const row of rows) {
    if (row.owners.some(function(pubkey) { return pubkey !== row.owner; })) failures.push(row.label + " signed by a non-owner key");
    if (row.relays.length < quorum) failures.push(row.label + " is on " + String(row.relays.length) + " of " + String(relayCount) + " relays, quorum is " + String(quorum));
    else if (row.relays.length < relayCount) warnings.push(row.label + " missing on " + row.missing.join(","));
  }
  return { failures, warnings };
}

function selfTest() {
  const owner = "o";
  const good = { label: "a", owner, owners: [owner, owner, owner], relays: ["r1", "r2", "r3"], missing: ["r4"] };
  assert.equal(quorum, 3);
  assert.deepEqual(judge([good], 4).failures, []);
  assert.equal(judge([good], 4).warnings.length, 1);
  assert.equal(judge([{ ...good, relays: ["r1", "r2"] }], 4).failures.length, 1, "below quorum did not fail");
  assert.equal(judge([{ ...good, owners: [owner, owner, "x"] }], 4).failures.length, 1, "a non-owner signature did not fail");
  console.log("RELAY_QUERY_SELF_TEST_PASS cases=4");
}

async function newest(pool, relay, owner, kind, dTag) {
  const timeout = new Promise(function(resolve) { setTimeout(function() { resolve([]); }, 10000); });
  const events = await Promise.race([pool.querySync([relay], { kinds: [kind], authors: [owner], "#d": [dTag], limit: 5 }, { maxWait: 8000 }).catch(function() { return []; }), timeout]);
  return events.sort(function(a, b) { return b.created_at - a.created_at; })[0] ?? null;
}

async function main() {
  const config = loadConfigFromEnvFile();
  const owner = ownerHex(config);
  const serverId = resolveServerId(config, owner);
  const wanted = [
    { label: "kind 34550 server", kind: 34550, d: config.zellousServerDTag },
    { label: "kind 30078 discover listing", kind: 30078, d: dtag("discover", serverId) },
    { label: "kind 30078 roles", kind: 30078, d: dtag("roles", serverId) },
    { label: "kind 30078 channel snapshot", kind: 30078, d: dtag("channels", serverId) }
  ];
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: false });
  const rows = [];
  try {
    for (const item of wanted) {
      const row = { label: item.label, owner, owners: [], relays: [], missing: [], names: [] };
      for (const relay of config.nostrRelays) {
        const event = await newest(pool, relay, owner, item.kind, item.d);
        if (!event) { row.missing.push(relay); continue; }
        row.relays.push(relay);
        row.owners.push(event.pubkey);
        if (item.kind === 34550) row.names.push(String((event.tags.find(function(tag) { return tag[0] === "name"; }) || [])[1] ?? ""));
      }
      if (row.relays.length < quorum) {
        for (const relay of [...row.missing]) {
          await new Promise(function(resolve) { setTimeout(resolve, 2000); });
          const again = await newest(pool, relay, owner, item.kind, item.d);
          if (!again) continue;
          row.missing = row.missing.filter(function(url) { return url !== relay; });
          row.relays.push(relay);
          row.owners.push(again.pubkey);
          if (item.kind === 34550) row.names.push(String((again.tags.find(function(tag) { return tag[0] === "name"; }) || [])[1] ?? ""));
          console.log("RELAY_QUERY_RETRY " + item.label + " answered on the second try from " + relay);
        }
      }
      rows.push(row);
    }
  } finally { pool.destroy(); }
  const verdict = judge(rows, config.nostrRelays.length);
  for (const warning of verdict.warnings) console.log("RELAY_QUERY_WARNING " + warning);
  for (const row of rows) if (row.names.length) console.log("RELAY_QUERY_NAMES " + JSON.stringify(row.names));
  assert.deepEqual(verdict.failures, [], verdict.failures.join("; "));
  console.log("RELAY_QUERY_PASS events=" + String(rows.length) + " quorum=" + String(quorum) + " relays=" + rows.map(function(row) { return String(row.relays.length); }).join("/") + " owner=" + owner);
  process.exit(0);
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
