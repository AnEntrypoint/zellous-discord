import test from "node:test";
import assert from "node:assert/strict";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "werift";
import { installCarryCodec, sendableChannel } from "../../src/voice/carry-codec.js";

interface Frame { payload: Buffer; at: number; close(): void }
const scope: Record<string, unknown> = {};
installCarryCodec(scope);
const Processor = scope.MediaStreamTrackProcessor as new (init: { track: MediaStreamTrack }) => { readable: ReadableStream<Frame> };
const Generator = scope.MediaStreamTrackGenerator as new (init: { kind: string }) => MediaStreamTrack & { writable: WritableStream<Frame> };

const packet = (payload: string, timestamp: number) => new RtpPacket(new RtpHeader({ version: 2, payloadType: 111, sequenceNumber: 1, timestamp, ssrc: 5 }), Buffer.from(payload));

test("a clone of a received track still yields the Opus that arrives on the original", async () => {
  const remote = new MediaStreamTrack({ kind: "audio", remote: true });
  const reader = new Processor({ track: remote.clone() }).readable.getReader();
  remote.onReceiveRtp.execute(packet("opus", 960));
  const { value } = await reader.read();
  assert.equal(value?.payload.toString(), "opus");
  assert.equal(value?.at, 20000);
  await reader.cancel();
});

test("what is written to a carried track comes out as RTP with its time kept", async () => {
  const track = new Generator({ kind: "audio" });
  const seen: Array<[string, number]> = [];
  track.onReceiveRtp.subscribe((rtp) => { seen.push([rtp.payload.toString(), rtp.header.timestamp]); });
  await track.writable.getWriter().write({ payload: Buffer.from("back"), at: 20000, close: () => {} });
  assert.deepEqual(seen, [["back", 960]]);
  assert.equal(track.readyState, "live");
});

test("a carried frame leaves the data channel as a Buffer", () => {
  const sent: unknown[] = [];
  const channel = sendableChannel({ send: (data: unknown) => { sent.push(data); } });
  channel.send(new Uint8Array([1, 2, 3]));
  assert.ok(Buffer.isBuffer(sent[0]));
});
