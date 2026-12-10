import test from "node:test";
import assert from "node:assert/strict";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "werift";
import { carryCodec, sendableChannel } from "../../src/voice/carry-codec.js";

const packet = (payload: string, timestamp: number) => new RtpPacket(new RtpHeader({ version: 2, payloadType: 111, sequenceNumber: 1, timestamp, ssrc: 5 }), Buffer.from(payload));

test("the Opus of a received track is handed to the carrier with its time, until stopped", () => {
  const remote = new MediaStreamTrack({ kind: "audio", remote: true });
  const seen: Array<[string, number]> = [];
  const encoding = carryCodec.encode(remote, (data, at) => { seen.push([Buffer.from(data).toString(), at]); });
  assert.equal(encoding.track, remote);
  remote.onReceiveRtp.execute(packet("opus", 960));
  encoding.stop();
  remote.onReceiveRtp.execute(packet("late", 1920));
  assert.deepEqual(seen, [["opus", 20000]]);
});

test("a carried person's Opus comes out of a track as RTP with its time kept", () => {
  const player = carryCodec.decode();
  const seen: Array<[string, number]> = [];
  player.track.onReceiveRtp.subscribe((rtp) => { seen.push([rtp.payload.toString(), rtp.header.timestamp]); });
  player.push(new Uint8Array(Buffer.from("back")), 20000);
  assert.deepEqual(seen, [["back", 960]]);
  assert.equal(player.track.readyState, "live");
  player.stop();
});

test("a carried frame leaves the data channel as a Buffer", () => {
  const sent: unknown[] = [];
  const channel = sendableChannel({ send: (data: unknown) => { sent.push(data); } });
  channel.send(new Uint8Array([1, 2, 3]));
  assert.ok(Buffer.isBuffer(sent[0]));
});
