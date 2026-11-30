import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event } from "nostr-tools";
import { guardedGet, guardedLookup } from "../../src/radio/fetch.js";
import { RADIO_DEFAULTS, RadioController, type RadioPool } from "../../src/radio/controller.js";

const fake = resolve("test/fixtures/fake-ffmpeg.mjs");
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

function pcmServer(): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    if (path === "/redirect") { response.writeHead(302, { location: "/pcm" }).end(); return; }
    if (path === "/loop") { response.writeHead(302, { location: "/loop" }).end(); return; }
    if (path !== "/pcm") { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": "application/octet-stream" });
    let phase = 0;
    const timer = setInterval(() => {
      const pcm = Buffer.alloc(3840 * 5);
      for (let sample = 0; sample < 960 * 5; sample += 1) { const value = Math.round(8000 * Math.sin(phase)); phase += (2 * Math.PI * 523) / 48000; pcm.writeInt16LE(value, sample * 4); pcm.writeInt16LE(value, sample * 4 + 2); }
      response.write(pcm);
    }, 50);
    request.on("close", () => clearInterval(timer));
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ server, port: (server.address() as { port: number }).port })));
}

const options = { allowPrivate: true, connectTimeoutMs: 2000, maxRedirects: 3 };

test("guarded get follows redirects, refuses private hosts, bad statuses and loops", async () => {
  const { server, port } = await pcmServer();
  try {
    const base = "http://127.0.0.1:" + String(port);
    const ok = await guardedGet(base + "/redirect", options);
    assert.equal(ok.finalUrl, base + "/pcm");
    ok.abort();
    await assert.rejects(guardedGet(base + "/pcm", { ...options, allowPrivate: false }), /URL_PRIVATE_ADDRESS/);
    await assert.rejects(guardedGet(base + "/missing", options), /HTTP_404/);
    await assert.rejects(guardedGet(base + "/loop", options), /TOO_MANY_REDIRECTS/);
    await assert.rejects(guardedGet("http://127.0.0.1:1/x", options), /FETCH_ECONNREFUSED/);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test("the connect-time lookup refuses a name that resolves to a private address", async () => {
  const stub = ((_host: string, _options: unknown, callback: (error: Error | null, addresses: Array<{ address: string; family: number }>) => void) => callback(null, [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.7", family: 4 }])) as never;
  const lookup = guardedLookup(false, stub);
  const verdict = await new Promise<string>((done) => lookup("radio.example", {}, (error) => done(error ? (error as NodeJS.ErrnoException).code ?? "error" : "ok")));
  assert.equal(verdict, "RADIO_PRIVATE_ADDRESS");
  const allowed = guardedLookup(true, stub);
  assert.equal(await new Promise<string>((done) => allowed("radio.example", {}, (error, address) => done(error ? "error" : String(address)))), "93.184.216.34");
});

test("bridge fetch mode streams a station into the decoder over HTTP and leaves no process behind", async () => {
  const { server, port } = await pcmServer();
  const ownerKey = generateSecretKey();
  const serverId = getPublicKey(ownerKey) + ":s";
  const roomId = "zellousaaaaaaaaaaaaaaaa";
  const handlers = new Map<string, (event: Event) => void>();
  const pool: RadioPool = { subscribe: (id, _filters, onEvent) => { handlers.set(id, onEvent); return null; }, unsubscribe: () => undefined };
  const frames: Buffer[] = [];
  const controller = new RadioController(pool, serverId, () => new Map([[roomId, "General"]]), { served: () => "General", push: (pcm) => { frames.push(pcm); }, drop: () => undefined }, { info: () => undefined, warn: () => undefined }, { ...RADIO_DEFAULTS, binary: fake, allowPrivate: true, fetchMode: "bridge", reconcileMs: 20 });
  controller.start();
  try {
    const marker = "port" + String(port);
    handlers.get("zdb-radio-" + serverId)!(finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-radio:" + roomId], ["s", serverId]], content: JSON.stringify({ v: 1, on: true, url: "http://127.0.0.1:" + String(port) + "/pcm?" + marker, name: "t", volume: 1 }) }, ownerKey));
    const start = Date.now();
    while (frames.length < 20 && Date.now() - start < 5000) await wait(20);
    assert.ok(frames.length >= 20, "no frames: " + JSON.stringify(controller.snapshot()));
    assert.equal(controller.snapshot().state, "playing");
  } finally {
    await controller.stop();
    server.close();
    server.closeAllConnections();
  }
  await wait(200);
  assert.equal(spawnSync("pgrep", ["-af", "fake-ffmpeg.mjs.*pipe:0"]).stdout.toString(), "");
});
