import { randomInt } from "node:crypto";
import { MediaStreamTrack, RtpHeader, RtpPacket } from "werift";

const OPUS_PAYLOAD_TYPE = 111;
const RTP_PER_MS = 48;

export interface ForwardCodec {
  encode(track: MediaStreamTrack, onPacket: (data: Uint8Array, micros: number) => void): { track: MediaStreamTrack; stop(): void };
  decode(): { track: MediaStreamTrack; push(data: Uint8Array, micros: number): void; stop(): void };
}

export const forwardCodec: ForwardCodec = {
  encode(track, onPacket) {
    const subscription = track.onReceiveRtp.subscribe((packet: RtpPacket) => {
      if (packet.payload?.length) onPacket(new Uint8Array(packet.payload), Math.round(packet.header.timestamp * 1000 / RTP_PER_MS));
    });
    return { track, stop: () => { subscription.unSubscribe(); } };
  },
  decode() {
    const track = new MediaStreamTrack({ kind: "audio" });
    const ssrc = randomInt(1, 0xffffffff);
    let sequence = randomInt(0, 0xffff);
    return {
      track,
      push(data, micros) {
        if (track.stopped) return;
        sequence = (sequence + 1) & 0xffff;
        const header = new RtpHeader({ version: 2, payloadType: OPUS_PAYLOAD_TYPE, sequenceNumber: sequence, timestamp: Math.round(micros * RTP_PER_MS / 1000) >>> 0, ssrc });
        track.writeRtp(new RtpPacket(header, Buffer.from(data)));
      },
      stop: () => { track.stop(); }
    };
  }
};

interface ByteChannel {
  send(data: unknown): void;
  onmessage?: unknown;
}

type MessageHandler = (event: { data: unknown }) => void;

export function byteChannel<T extends ByteChannel>(channel: T): T {
  const send = channel.send.bind(channel);
  channel.send = (data: unknown): void => { send(data instanceof Uint8Array && !Buffer.isBuffer(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : data); };
  let wrapped: MessageHandler | undefined;
  Object.defineProperty(channel, "onmessage", {
    configurable: true,
    enumerable: true,
    get: () => wrapped,
    set: (handler: MessageHandler | undefined) => {
      wrapped = handler && ((event) => { handler({ data: event.data instanceof Uint8Array ? new Uint8Array(event.data) : event.data }); });
    }
  });
  return channel;
}
