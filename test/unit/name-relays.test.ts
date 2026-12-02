import test from "node:test";
import assert from "node:assert/strict";
import { createNameRelays, relayRequestState } from "../../src/live/name-sources.js";

test("name lookups have their own relay connections, so a full shared pool cannot queue them", () => {
  const pool = createNameRelays(["ws://127.0.0.1:9"]);
  try {
    assert.equal(typeof pool.subscribe, "function");
    assert.deepEqual(relayRequestState(pool.relays as unknown as Map<string, unknown>).map((relay) => [relay.url, relay.open, relay.queued]), [["ws://127.0.0.1:9", 0, 0]]);
  } finally { pool.disconnect(); }
  const queued = relayRequestState(new Map([["wss://r", { ws: { readyState: 1 }, subIds: new Set(["zdb-chat-x"]), queue: ["zdb-name-y"], deferred: new Set(), maxReqs: 1 }]]));
  assert.deepEqual(queued[0].waiting, ["zdb-name-y"]);
});
