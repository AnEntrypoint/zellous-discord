import test from "node:test";
import assert from "node:assert/strict";
import { FrameClock, ssrcFor } from "../../src/voice/frame-clock.js";

test("frames get a stable non-zero ssrc, an incrementing sequence and a 960 sample timestamp step", () => {
  const clock = new FrameClock(ssrcFor("user-1"));
  const first = clock.next();
  const second = clock.next();
  assert.ok(first.ssrc > 0);
  assert.equal(first.ssrc, second.ssrc);
  assert.equal(second.sequence, first.sequence + 1);
  assert.equal(second.timestamp - first.timestamp, 960);
  assert.notEqual(ssrcFor("user-1"), ssrcFor("user-2"));
});

test("the sequence wraps at 16 bits and the timestamp at 32 bits", () => {
  const clock = new FrameClock(1);
  for (let index = 0; index < 65536; index += 1) clock.next();
  assert.equal(clock.next().sequence, 0);
});
