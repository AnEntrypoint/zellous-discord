import assert from "node:assert/strict";
import test from "node:test";
import { OpusMixer } from "../../src/voice/mixer.js";

const stall = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

test("the mixer clock follows wall time when the process is busy, so a wall-clock source is never dropped", async () => {
  let emitted = 0;
  let refused = 0;
  const mixer = new OpusMixer(() => { emitted += 1; }, 20, 0);
  const frame = Buffer.alloc(960 * 4, 1);
  const started = performance.now();
  let fed = 0;
  mixer.start();
  const feed = setInterval(() => { while (fed * 20 < performance.now() - started) { fed += 1; if (!mixer.pushPcm("radio", frame, true)) refused += 1; } }, 5);
  const busy = setInterval(() => stall(15), 23);
  await new Promise((done) => setTimeout(done, 3000));
  clearInterval(feed);
  clearInterval(busy);
  const ticksDue = Math.floor((performance.now() - started) / 20);
  mixer.stop();
  assert.equal(refused, 0, "frames refused by a full queue");
  assert.ok(emitted >= ticksDue - 12, "emitted " + emitted + " of " + ticksDue);
});
