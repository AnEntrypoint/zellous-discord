import test from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event } from "nostr-tools";
import { applyGain, RADIO_DEFAULTS, RadioController, type RadioPool } from "../../src/radio/controller.js";

const fake = resolve("test/fixtures/fake-ffmpeg.mjs");
const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);
const serverId = owner + ":discord-1";
const roomId = "zellousaaaaaaaaaaaaaaaa";

function setup(binary: string, served: string | null = "General", startupTimeoutMs = 400) {
  const handlers = new Map<string, (event: Event) => void>();
  const pool: RadioPool = { subscribe: (id, _filters, onEvent) => { handlers.set(id, onEvent); return null; }, unsubscribe: (id) => { handlers.delete(id); } };
  const frames: Buffer[] = [];
  let drops = 0;
  const sink = { served: () => served, push: (pcm: Buffer) => { frames.push(pcm); }, drop: () => { drops += 1; } };
  const log = { info: () => undefined, warn: () => undefined };
  const options = { ...RADIO_DEFAULTS, binary, allowPrivate: true, fetchMode: "ffmpeg" as const, backoffBaseMs: 30, backoffMaxMs: 60, startupTimeoutMs, stallTimeoutMs: 400, healthyAfterMs: 100000, reconcileMs: 20 };
  const controller = new RadioController(pool, serverId, () => new Map([[roomId, "General"]]), sink, log, options);
  controller.start();
  let stamp = Math.floor(Date.now() / 1000);
  const publish = (content: object) => handlers.get("zdb-radio-" + serverId)!(finalizeEvent({ kind: 30078, created_at: stamp++, tags: [["d", "zellous-radio:" + roomId], ["s", serverId]], content: JSON.stringify({ v: 1, name: "t", ...content }) }, ownerKey));
  return { controller, frames, publish, drops: () => drops };
}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return true; await wait(20); }
  return check();
}

test("gain scales samples and clamps", () => {
  const frame = Buffer.alloc(8);
  frame.writeInt16LE(10000, 0); frame.writeInt16LE(-10000, 2); frame.writeInt16LE(32767, 4); frame.writeInt16LE(-32768, 6);
  const half = applyGain(frame, 0.5);
  assert.deepEqual([half.readInt16LE(0), half.readInt16LE(2), half.readInt16LE(4), half.readInt16LE(6)], [5000, -5000, 16384, -16384]);
  assert.equal(applyGain(frame, 1), frame);
});

test("an owner-signed config plays, pushes paced frames, and off stops the decoder and drops the source", async () => {
  const { controller, frames, publish, drops } = setup(fake);
  try {
    publish({ on: true, url: "http://127.0.0.1:9/tone", volume: 1 });
    assert.ok(await until(() => frames.length >= 10, 4000), "no frames reached the sink");
    const pid = controller.snapshot();
    assert.equal(pid.state, "playing");
    assert.equal(frames[0].length, 3840);
    const before = drops();
    publish({ on: false, url: "http://127.0.0.1:9/tone", volume: 1 });
    await wait(1100);
    assert.ok(drops() > before, "the radio source was not dropped");
    const settled = frames.length;
    await wait(200);
    assert.equal(frames.length, settled, "frames kept flowing after off");
    assert.equal(controller.snapshot().state, "off");
  } finally {
    await controller.stop();
  }
});

test("nothing plays when the bridge does not serve the channel", async () => {
  const { controller, frames, publish } = setup(fake, "Other");
  try {
    publish({ on: true, url: "http://127.0.0.1:9/tone", volume: 1 });
    await wait(600);
    assert.equal(frames.length, 0);
    assert.equal(controller.snapshot().state, "not-served");
  } finally {
    await controller.stop();
  }
});

test("a missing decoder is a named degraded feature, not a failure", async () => {
  const { controller, frames, publish } = setup("definitely-not-installed-ffmpeg");
  try {
    assert.deepEqual(controller.features(), []);
    publish({ on: true, url: "http://127.0.0.1:9/tone", volume: 1 });
    await wait(300);
    assert.deepEqual(controller.features(), ["radio-decoder-missing"]);
    assert.equal(controller.snapshot().state, "decoder-missing");
    assert.equal(frames.length, 0);
  } finally {
    await controller.stop();
  }
});

test("on with an empty url is not played and shows as radio-config-invalid", async () => {
  const { controller, frames, publish } = setup(fake);
  try {
    publish({ on: true, url: "", volume: 1 });
    await wait(400);
    assert.deepEqual(controller.features(), ["radio-config-invalid"]);
    assert.equal(controller.snapshot().invalidConfigs, 1);
    assert.equal(controller.snapshot().restarts, 0);
    assert.equal(frames.length, 0);
    publish({ on: false, url: "", volume: 1 });
    await wait(100);
    assert.deepEqual(controller.features(), []);
  } finally {
    await controller.stop();
  }
});

test("an unreachable stream backs off, stops after the cap and shows in features and samples", async () => {
  const { controller, publish } = setup(fake, "General", 8000);
  try {
    publish({ on: true, url: "http://127.0.0.1:9/fail", volume: 1 });
    assert.ok(await until(() => controller.snapshot().state === "failed", 30000), "state never reached failed: " + controller.snapshot().state);
    const snapshot = controller.snapshot();
    assert.equal(snapshot.restarts, RADIO_DEFAULTS.maxConsecutiveFailures);
    assert.match(String(snapshot.lastError), /EXITED/);
    assert.deepEqual(controller.features(), ["radio-stream-failed"]);
    const restarts = controller.samples().find((sample) => sample.name === "radio.restarts")!.value;
    await wait(400);
    assert.equal(controller.snapshot().restarts, restarts, "restarts were not capped");
    assert.equal(controller.samples().find((sample) => sample.name === "radio.stream_failed")!.value, 1);
  } finally {
    await controller.stop();
  }
});

test("a silent stream is killed by the startup timeout and no decoder process is left", async () => {
  const { controller, publish } = setup(fake);
  try {
    publish({ on: true, url: "http://127.0.0.1:9/silent", volume: 1 });
    assert.ok(await until(() => controller.snapshot().restarts >= 1, 2000));
    assert.ok(await until(() => controller.snapshot().lastError?.startsWith("STARTUP_TIMEOUT") === true, 3000), String(controller.snapshot().lastError));
  } finally {
    await controller.stop();
  }
  await wait(100);
  const found = spawnSync("pgrep", ["-af", "fake-ffmpeg.mjs.*127.0.0.1:9/silent"]).stdout.toString();
  assert.equal(found, "", "a decoder process is still running: " + found);
});
