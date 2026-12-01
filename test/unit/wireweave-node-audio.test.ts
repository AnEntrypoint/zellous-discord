import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installNodeMediaGlobals } from "../../src/wireweave-node.js";

type Ctx = Record<string, (...args: unknown[]) => unknown> & { state: string };

function context(): Ctx {
  installNodeMediaGlobals();
  const Constructor = (globalThis as unknown as { AudioContext: new () => Ctx }).AudioContext;
  return new Constructor();
}

const pinned = (file: string) => pathToFileURL(resolve("node_modules/wireweave/src/" + file)).href;

test("the Node audio context stays suspended and offers every node the wireweave clip bus builds", async () => {
  const ctx = context();
  assert.equal(ctx.state, "suspended");
  for (const method of ["createMediaStreamDestination", "createMediaStreamSource", "createGain", "createDynamicsCompressor", "createBufferSource", "createAnalyser", "addEventListener", "removeEventListener"]) assert.equal(typeof ctx[method], "function", method);
  await (ctx.resume as () => Promise<void>)();
  assert.equal(ctx.state, "suspended");
});

test("the pinned wireweave builds its clip bus on the Node context and keeps sending the bridge's own stream", async () => {
  const { createClipBus } = await import(pinned("clip-bus.js")) as { createClipBus: (ctx: unknown, options: object) => { dispose(): void } };
  const { buildClipBus, outStream, disposeClipBus } = await import(pinned("voice-clips.js")) as { buildClipBus: (session: object) => unknown; outStream: (session: object) => unknown; disposeClipBus: (session: object) => void };
  const ctx = context();
  createClipBus(ctx, {}).dispose();
  const localStream = { id: "bridge-own-stream", getAudioTracks: () => [{ id: "bridge-track" }] };
  const session: Record<string, unknown> = { localStream, _ensureAudioCtx: () => ctx, peers: new Map(), audioSettings: { inputGain: 1, channelMode: "stereo", noiseSuppression: "browser" } };
  assert.ok(buildClipBus(session));
  assert.equal(outStream(session), localStream);
  disposeClipBus(session);
});
