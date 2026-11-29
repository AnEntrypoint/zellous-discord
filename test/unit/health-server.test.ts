import test from "node:test";
import assert from "node:assert/strict";
import { HealthServer } from "../../src/health.js";
import { Metrics } from "../../src/observability.js";

async function boot(options: ConstructorParameters<typeof HealthServer>[4], status = "ok") {
  const server = new HealthServer(0, new Metrics(), () => ({ status }), () => ({ status: 200, body: { accepted: true } }), options);
  await server.start();
  return { server, base: "http://127.0.0.1:" + String(server.port_()) };
}

test("the health server binds loopback by default", async () => {
  const { server } = await boot({});
  const address = (server as unknown as { server: { address(): { address: string } } }).server.address();
  assert.equal(address.address, "127.0.0.1");
  await server.stop();
});

test("/ready answers 503 until the service is ready and /health answers 503 while stopping", async () => {
  let ready = false;
  const { server, base } = await boot({ ready: () => ({ ready, reason: ready ? undefined : "ENGINE_NOT_STARTED" }) }, "stopping");
  assert.equal((await fetch(base + "/ready")).status, 503);
  ready = true;
  assert.equal((await fetch(base + "/ready")).status, 200);
  assert.equal((await fetch(base + "/health")).status, 503);
  await server.stop();
});

test("/health stays 200 when degraded", async () => {
  const { server, base } = await boot({}, "degraded");
  assert.equal((await fetch(base + "/health")).status, 200);
  await server.stop();
});

test("/voice-proof needs the bearer token when one is configured", async () => {
  const { server, base } = await boot({ authToken: "proof-token-value" });
  const post = (headers: Record<string, string>) => fetch(base + "/voice-proof", { method: "POST", headers, body: "{}" });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ authorization: "Bearer wrong-token-value" })).status, 401);
  assert.equal((await post({ authorization: "Bearer proof-token-value" })).status, 200);
  await server.stop();
});

test("/voice-proof without a configured token accepts loopback peers only", async () => {
  const { server, base } = await boot({});
  assert.equal((await fetch(base + "/voice-proof", { method: "POST", body: "{}" })).status, 200);
  await server.stop();
});

test("/metrics serves Prometheus text to loopback and demands the token when one is set", async () => {
  const open = await boot({ metricsText: () => "zdb_x_total 1\n" });
  const text = await fetch(open.base + "/metrics");
  assert.equal(text.status, 200);
  assert.match(String(text.headers.get("content-type")), /text\/plain/);
  assert.equal(await text.text(), "zdb_x_total 1\n");
  assert.equal((await fetch(open.base + "/metrics.json")).status, 200);
  await open.server.stop();
  const closed = await boot({ authToken: "metrics-token-value", metricsText: () => "zdb_x_total 1\n" });
  assert.equal((await fetch(closed.base + "/metrics")).status, 401);
  assert.equal((await fetch(closed.base + "/metrics", { headers: { authorization: "Bearer metrics-token-value" } })).status, 200);
  await closed.server.stop();
});
