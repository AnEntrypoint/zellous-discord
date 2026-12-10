import { randomInt } from "node:crypto";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "werift";

const OPUS_PAYLOAD_TYPE = 111;
const RTP_PER_MS = 48;

interface Frame {
  payload: Buffer;
  at: number;
  sampleRate: number;
  numberOfChannels: number;
  close(): void;
}

interface Chunk {
  byteLength: number;
  timestamp: number;
  copyTo(target: Uint8Array): void;
}

type Cloned = MediaStreamTrack & { zdbOrigin?: MediaStreamTrack };

function frameOf(payload: Buffer, at: number): Frame {
  return { payload, at, sampleRate: 48000, numberOfChannels: 2, close: () => {} };
}

function keepOrigin(): void {
  const prototype = MediaStreamTrack.prototype as unknown as { clone(this: MediaStreamTrack): Cloned; zdbOriginKept?: boolean };
  if (prototype.zdbOriginKept) return;
  prototype.zdbOriginKept = true;
  const clone = prototype.clone;
  prototype.clone = function (this: MediaStreamTrack): Cloned {
    const copy = clone.call(this);
    copy.zdbOrigin = (this as Cloned).zdbOrigin ?? this;
    return copy;
  };
}

class TrackProcessor {
  readonly readable: ReadableStream<Frame>;
  constructor({ track }: { track: Cloned }) {
    const source = track.zdbOrigin?.remote ? track.zdbOrigin : track;
    let subscription: { unSubscribe(): void } | null = null;
    this.readable = new ReadableStream<Frame>({
      start: (controller) => {
        subscription = source.onReceiveRtp.subscribe((packet: RtpPacket) => {
          if (!packet.payload?.length || (controller.desiredSize ?? 0) < -50) return;
          controller.enqueue(frameOf(Buffer.from(packet.payload), Math.round(packet.header.timestamp * 1000 / RTP_PER_MS)));
        });
      },
      cancel: () => { subscription?.unSubscribe(); }
    }, { highWaterMark: 1 });
  }
}

class PassEncoder {
  state = "unconfigured";
  constructor(private readonly init: { output: (chunk: Chunk) => void }) {}
  configure(): void { this.state = "configured"; }
  encode(frame: Frame): void {
    this.init.output({ byteLength: frame.payload.length, timestamp: frame.at, copyTo: (target) => { target.set(frame.payload); } });
  }
  close(): void { this.state = "closed"; }
}

class PassChunk {
  readonly payload: Buffer;
  readonly at: number;
  constructor(init: { timestamp: number; data: Uint8Array }) {
    this.payload = Buffer.from(init.data);
    this.at = init.timestamp;
  }
}

class PassDecoder {
  state = "unconfigured";
  constructor(private readonly init: { output: (frame: Frame) => void }) {}
  configure(): void { this.state = "configured"; }
  decode(chunk: PassChunk): void { this.init.output(frameOf(chunk.payload, chunk.at)); }
  close(): void { this.state = "closed"; }
}

function TrackGenerator(): MediaStreamTrack {
  const track = new MediaStreamTrack({ kind: "audio" });
  const ssrc = randomInt(1, 0xffffffff);
  let sequence = randomInt(0, 0xffff);
  const writable = new WritableStream<Frame>({
    write: (frame) => {
      sequence = (sequence + 1) & 0xffff;
      const header = new RtpHeader({ version: 2, payloadType: OPUS_PAYLOAD_TYPE, sequenceNumber: sequence, timestamp: Math.round(frame.at * RTP_PER_MS / 1000) >>> 0, ssrc });
      if (!track.stopped) track.writeRtp(new RtpPacket(header, frame.payload));
    }
  });
  return Object.assign(track, { writable });
}

export function installCarryCodec(target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): boolean {
  if (typeof target.AudioEncoder === "function") return false;
  keepOrigin();
  Object.assign(target, { MediaStreamTrackProcessor: TrackProcessor, MediaStreamTrackGenerator: TrackGenerator, AudioEncoder: PassEncoder, AudioDecoder: PassDecoder, EncodedAudioChunk: PassChunk });
  return true;
}

interface Channel {
  send(data: unknown): void;
}

export function sendableChannel<T extends Channel>(channel: T): T {
  const send = channel.send.bind(channel);
  channel.send = (data: unknown): void => { send(data instanceof Uint8Array && !Buffer.isBuffer(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : data); };
  return channel;
}
