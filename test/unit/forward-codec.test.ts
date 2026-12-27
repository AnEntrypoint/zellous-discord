import test from "node:test";
import assert from "node:assert/strict";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "werift";
import { byteChannel, forwardCodec } from "../../src/voice/forward-codec.js";
import { MESH_VOICE_KIND } from "../../src/voice/zellous.js";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const packet = (payload: string, timestamp: number) => new RtpPacket(new RtpHeader({ version: 2, payloadType: 111, sequenceNumber: 1, timestamp, ssrc: 5 }), Buffer.from(payload));

test("the Opus of a track is handed to the mesh with its time, until stopped", () => {
  const remote = new MediaStreamTrack({ kind: "audio", remote: true });
  const seen: Array<[string, number]> = [];
  const encoding = forwardCodec.encode(remote, (data, at) => { seen.push([Buffer.from(data).toString(), at]); });
  assert.equal(encoding.track, remote);
  remote.onReceiveRtp.execute(packet("opus", 960));
  encoding.stop();
  remote.onReceiveRtp.execute(packet("late", 1920));
  assert.deepEqual(seen, [["opus", 20000]]);
});

test("forwarded Opus comes out of a track as RTP with its time kept", () => {
  const player = forwardCodec.decode();
  const seen: Array<[string, number]> = [];
  player.track.onReceiveRtp.subscribe((rtp) => { seen.push([rtp.payload.toString(), rtp.header.timestamp]); });
  player.push(new Uint8Array(Buffer.from("back")), 20000);
  assert.deepEqual(seen, [["back", 960]]);
  assert.equal(player.track.readyState, "live");
  player.stop();
});

test("a data channel sends werift a Buffer and hands the mesh a plain copy of what arrived", () => {
  const sent: unknown[] = [];
  const channel = byteChannel<{ send(data: unknown): void; onmessage?: (event: { data: unknown }) => void }>({ send: (data: unknown) => { sent.push(data); } });
  channel.send(new Uint8Array([1, 2, 3]));
  assert.ok(Buffer.isBuffer(sent[0]));
  const got: unknown[] = [];
  channel.onmessage = (event) => { got.push(event.data); };
  const pooled = Buffer.from([9, 8, 7]);
  channel.onmessage!({ data: pooled });
  channel.onmessage!({ data: "text" });
  const bytes = got[0] as Uint8Array;
  assert.equal(Buffer.isBuffer(bytes), false);
  assert.deepEqual([...bytes.slice().buffer.byteLength === 3 ? bytes : []], [9, 8, 7]);
  assert.equal(got[1], "text");
});

test("the bridge gates the same mesh message kind the pinned wireweave sends voice as", async () => {
  const wire = await import(pathToFileURL(resolve("node_modules/wireweave/src/mesh/wire.js")).href) as { KIND: { VOICE: number } };
  assert.equal(MESH_VOICE_KIND, wire.KIND.VOICE);
});
