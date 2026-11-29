import test from "node:test";
import assert from "node:assert/strict";
import { connectivityFeatures, relayStateFrom, type GatewayState } from "../../src/connectivity.js";

const gateway = (ready: boolean): GatewayState => ({ ready, status: 0, pingMs: 90, disconnects: 0, reconnecting: 0, resumes: 0, recovering: !ready, rebuilds: 0, lastReadyAt: null });
const urls = ["wss://a", "wss://b", "wss://c", "wss://d"];

test("relay state counts only open sockets and names the down relays", () => {
  const state = relayStateFrom(urls, urls, (url) => (url === "wss://d" ? 3 : url === "wss://c" ? undefined : 1), 3);
  assert.deepEqual(state.connected, ["wss://a", "wss://b"]);
  assert.deepEqual(state.down, ["wss://c", "wss://d"]);
  assert.equal(state.quorum, 3);
});

test("the pool's active list is used, so a rotated relay would show", () => {
  const state = relayStateFrom(urls, ["wss://a", "wss://x"], () => 1, 3);
  assert.deepEqual(state.connected, ["wss://a", "wss://x"]);
  assert.deepEqual(state.configured, urls);
});

test("one relay down keeps the quorum and reads no feature; two down is below quorum", () => {
  const one = relayStateFrom(urls, urls, (url) => (url === "wss://d" ? 3 : 1), 3);
  assert.deepEqual(connectivityFeatures(gateway(true), one), []);
  const two = relayStateFrom(urls, urls, (url) => (url === "wss://d" || url === "wss://c" ? 3 : 1), 3);
  assert.deepEqual(connectivityFeatures(gateway(true), two), ["relays-below-quorum"]);
});

test("a gateway that is not ready is a degraded feature and a missing gateway or relay state adds none", () => {
  assert.deepEqual(connectivityFeatures(gateway(false), null), ["discord-gateway"]);
  assert.deepEqual(connectivityFeatures(null, null), []);
  const small = relayStateFrom(["wss://a", "wss://b"], ["wss://a", "wss://b"], () => 1, 3);
  assert.deepEqual(connectivityFeatures(gateway(true), small), []);
});
