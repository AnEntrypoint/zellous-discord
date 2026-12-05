import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { acquireRelayBudget } from "../../dist/relay-budget.js";

function within(promise, ms, fallback) {
  return Promise.race([promise, new Promise(function(resolve) { setTimeout(function() { resolve(fallback); }, ms).unref(); })]);
}

export async function queryEach(relays, filters) {
  useWebSocketImplementation(globalThis.WebSocket);
  const rows = await Promise.all(relays.map(async function(relay) {
    const pool = new SimplePool({ enableReconnect: false });
    try {
      const found = new Map();
      for (const filter of filters) for (const event of await within(pool.querySync([relay], filter, { maxWait: 8000 }).catch(function() { return []; }), 12000, [])) found.set(event.id, event);
      return [relay, [...found.values()].sort(function(a, b) { return b.created_at - a.created_at; })];
    } finally { pool.destroy(); }
  }));
  return Object.fromEntries(rows);
}

export async function publishAll(config, relays, event) {
  useWebSocketImplementation(globalThis.WebSocket);
  await acquireRelayBudget(config, 1);
  return Object.fromEntries(await Promise.all(relays.map(async function(relay) {
    const pool = new SimplePool({ enableReconnect: false });
    try {
      const settled = Promise.allSettled(pool.publish([relay], event)).then(function(results) {
        return results[0].status === "fulfilled" ? "accepted " + String(results[0].value || "") : "refused: " + String(results[0].reason?.message ?? results[0].reason);
      });
      return [relay, String(await within(settled, 15000, "no answer in 15 s")).trim()];
    } finally { pool.destroy(); }
  })));
}

export async function publishEach(config, relays, event) {
  useWebSocketImplementation(globalThis.WebSocket);
  const answers = {};
  for (const relay of relays) {
    await acquireRelayBudget(config, 1);
    const pool = new SimplePool({ enableReconnect: false });
    try {
      const settled = Promise.allSettled(pool.publish([relay], event)).then(function(results) {
        return results[0].status === "fulfilled" ? "accepted " + String(results[0].value || "") : "refused: " + String(results[0].reason?.message ?? results[0].reason);
      });
      answers[relay] = String(await within(settled, 15000, "no answer in 15 s")).trim();
    } finally { pool.destroy(); }
  }
  return answers;
}
