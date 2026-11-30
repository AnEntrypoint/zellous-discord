import assert from "node:assert/strict";
import OpusScript from "opusscript";
import { OpusMixer } from "../dist/voice/mixer.js";

const RATE = 48000;
const FRAME = 960;
const SPEECH_HZ = 440;
const CLIP_HZ = 1320;

function amplitudeAt(samples, hz) {
  let re = 0;
  let im = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const angle = (2 * Math.PI * hz * index) / RATE;
    re += samples[index] * Math.cos(angle);
    im += samples[index] * Math.sin(angle);
  }
  return (2 * Math.sqrt(re * re + im * im)) / samples.length;
}

function frames(count, parts) {
  const out = [];
  for (let frame = 0; frame < count; frame += 1) {
    const pcm = Buffer.alloc(FRAME * 4);
    for (let sample = 0; sample < FRAME; sample += 1) {
      const t = frame * FRAME + sample;
      let value = 0;
      for (const part of parts) if (frame >= (part.from ?? 0) && frame < (part.to ?? count)) value += part.amp * Math.sin((2 * Math.PI * part.hz * t) / RATE);
      const clamped = Math.max(-32768, Math.min(32767, Math.round(value)));
      pcm.writeInt16LE(clamped, sample * 4);
      pcm.writeInt16LE(clamped, sample * 4 + 2);
    }
    out.push(pcm);
  }
  return out;
}

async function run({ speech, clip, clipFrames, limiter = true }) {
  const total = 140;
  const clipFrom = 40;
  const clipTo = clipFrom + clipFrames;
  const playerStream = frames(total, [{ hz: SPEECH_HZ, amp: speech }, { hz: CLIP_HZ, amp: clip, from: clipFrom, to: clipTo }]);
  const otherStream = frames(total, [{ hz: SPEECH_HZ * 2.5, amp: speech }]);
  const encoders = [new OpusScript(RATE, 2, OpusScript.Application.AUDIO), new OpusScript(RATE, 2, OpusScript.Application.AUDIO)];
  const decoder = new OpusScript(RATE, 2, OpusScript.Application.AUDIO);
  const emitted = [];
  const mixer = new OpusMixer((opus) => emitted.push(Buffer.from(decoder.decode(opus))), 2, 0);
  let maxSources = 0;
  mixer.start();
  const started = Date.now();
  for (let frame = 0; frame < total; frame += 1) {
    mixer.push("player", Buffer.from(encoders[0].encode(playerStream[frame], FRAME)));
    mixer.push("other", Buffer.from(encoders[1].encode(otherStream[frame], FRAME)));
    maxSources = Math.max(maxSources, mixer.counters().sources);
    const wait = started + (frame + 1) * 20 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
  await new Promise((resolve) => setTimeout(resolve, 120));
  const counters = mixer.counters();
  mixer.stop();
  for (const encoder of encoders) encoder.delete();
  decoder.delete();
  const mono = [];
  let hardClipped = 0;
  let peak = 0;
  for (const pcm of emitted) for (let index = 0; index < pcm.length; index += 4) {
    const value = pcm.readInt16LE(index);
    mono.push(value);
    if (Math.abs(value) >= 32767) hardClipped += 1;
    if (Math.abs(value) > peak) peak = Math.abs(value);
  }
  const frameCount = Math.floor(mono.length / FRAME);
  const slice = (from, to) => mono.slice(from * FRAME, to * FRAME);
  const during = slice(clipFrom + 10, clipTo - 5);
  const before = slice(10, clipFrom - 5);
  const after = slice(clipTo + 25, Math.min(frameCount, total - 5));
  return { frameCount, peak, hardClipped, maxSources, sourcesAfter: counters.sources, limiter: counters.limiter, speechBefore: amplitudeAt(before, SPEECH_HZ), speechDuring: amplitudeAt(during, SPEECH_HZ), clipDuring: amplitudeAt(during, CLIP_HZ), speechAfter: amplitudeAt(after, SPEECH_HZ), clipAfter: amplitudeAt(after, CLIP_HZ), limitedFrames: counters.limiter.limitedFrames };
}

export function judge(result, expectedClip) {
  const problems = [];
  if (result.frameCount < 100) problems.push("the mixer emitted only " + result.frameCount + " frames");
  if (result.hardClipped > 0) problems.push(result.hardClipped + " samples reached full scale");
  if (result.peak >= 31500) problems.push("peak " + result.peak + " is within 5 percent of full scale");
  if (result.speechDuring < result.speechBefore * 0.6) problems.push("the human mix dropped during the clip: " + result.speechDuring.toFixed(0) + " against " + result.speechBefore.toFixed(0));
  if (result.clipDuring < expectedClip * 0.5) problems.push("the clip is not audible: " + result.clipDuring.toFixed(0) + " at " + CLIP_HZ + " Hz");
  if (result.speechAfter < result.speechBefore * 0.9) problems.push("speech did not recover after the clip: " + result.speechAfter.toFixed(0) + " against " + result.speechBefore.toFixed(0));
  if (result.clipAfter > expectedClip * 0.05) problems.push("the clip tone is still present after it ended: " + result.clipAfter.toFixed(0));
  if (result.maxSources !== 2 || result.sourcesAfter !== 2) problems.push("mixer sources changed during the clip: max " + result.maxSources + ", after " + result.sourcesAfter);
  return problems;
}

async function main() {
  const hot = await run({ speech: 14000, clip: 24000, clipFrames: 40 });
  const hotProblems = judge(hot, 24000);
  const idle = await run({ speech: 9000, clip: 9000, clipFrames: 40 });
  const idleProblems = judge(idle, 9000);
  const idleUnity = idle.limiter.limitedFrames === 0;
  const sumPeak = 14000 + 24000 + 14000;
  console.log(JSON.stringify({ hot: { ...hot, problems: hotProblems }, quiet: { ...idle, problems: idleProblems, limiterUntouched: idleUnity }, sumPeakWithoutLimiter: sumPeak }));
  assert.deepEqual(hotProblems, [], "limited clip on top of speech failed: " + hotProblems.join("; "));
  assert.deepEqual(idleProblems, [], "quiet clip failed: " + idleProblems.join("; "));
  assert.ok(idleUnity, "the limiter changed a mix that was under the threshold");
  assert.ok(hot.limiter.limitedFrames > 0 && hot.limiter.overSamples > 0, "a hard clamp would have clipped nothing in the hot case, so the limiter was never needed");
  assert.ok(hot.limiter.peakIn > 32767, "the hot case did not exceed full scale before limiting, so it proves nothing");
  console.log("CLIP_WITNESS_OK peak " + hot.peak + " hardClipped " + hot.hardClipped + " speech during/before " + (hot.speechDuring / hot.speechBefore).toFixed(2) + " clip " + hot.clipDuring.toFixed(0));
}

function selfTest() {
  const good = { frameCount: 140, peak: 29000, hardClipped: 0, maxSources: 2, sourcesAfter: 2, speechBefore: 1000, speechDuring: 800, clipDuring: 20000, speechAfter: 1000, clipAfter: 0 };
  assert.deepEqual(judge(good, 24000), []);
  const cases = [
    [{ ...good, hardClipped: 5 }, "hard clipping"],
    [{ ...good, peak: 32000 }, "near full-scale peak"],
    [{ ...good, speechDuring: 100 }, "dropped human mix"],
    [{ ...good, clipDuring: 100 }, "inaudible clip"],
    [{ ...good, speechAfter: 300 }, "no recovery"],
    [{ ...good, clipAfter: 5000 }, "clip left in the mix"],
    [{ ...good, sourcesAfter: 3 }, "extra source left"],
    [{ ...good, frameCount: 10 }, "no output"]
  ];
  for (const [result, label] of cases) assert.ok(judge(result, 24000).length > 0, label + " was not caught");
  console.log("CLIP_WITNESS_SELF_TEST_OK " + cases.length);
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
