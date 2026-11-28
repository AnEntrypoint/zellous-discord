import type { Config } from "../config.js";
import { deriveSecretKey, loadOrCreateSeed, publicKeyHex } from "../identity.js";
import type { Logger } from "../logger.js";
import { RtpHeader, RtpPacket } from "werift";
import { createNodeWireweave } from "../wireweave-node.js";

export function voiceBridgeKey(config: Config): Uint8Array {
  return deriveSecretKey(loadOrCreateSeed(config.bridgeStateDir), "zellous-voice-bridge");
}

export function voiceBridgePubkey(config: Config): string {
  return publicKeyHex(voiceBridgeKey(config));
}

export interface ZellousVoiceState {
  channel: string | null;
  connected: boolean;
  pubkey: string;
  relays: number;
}

export class ZellousVoiceBridge {
  private ww: any = null;
  private channel: string | null = null;
  private chain: Promise<void> = Promise.resolve();
  private sequence = Math.floor(Math.random() * 60000);
  private timestamp = Math.floor(Math.random() * 1000000);
  private lastWrite = 0;
  private readonly ssrc = Math.floor(Math.random() * 0xfffffff) + 1;
  private sent = 0;
  private received = 0;

  constructor(private readonly config: Config, private readonly serverId: string, private readonly logger: Logger, private readonly onOpus: (peerPubkey: string, opus: Buffer) => void = () => {}) {}

  writeOpus(opus: Buffer): boolean {
    const track = this.ww?.voice?.localStream?.getAudioTracks?.()[0];
    if (!track || typeof track.writeRtp !== "function" || !this.channel) return false;
    const now = Date.now();
    const gap = this.lastWrite === 0 ? 20 : Math.min(now - this.lastWrite, 1000);
    this.lastWrite = now;
    this.timestamp = (this.timestamp + Math.max(1, Math.round(gap * 48))) >>> 0;
    this.sequence = (this.sequence + 1) & 0xffff;
    const header = new RtpHeader({ version: 2, payloadType: 111, sequenceNumber: this.sequence, timestamp: this.timestamp, ssrc: this.ssrc, marker: gap > 100 });
    try { track.writeRtp(new RtpPacket(header, opus)); } catch (error) {
      this.logger.warn("zellous voice write failed", { message: error instanceof Error ? error.message : String(error) });
      return false;
    }
    this.sent += 1;
    return true;
  }

  private lastLogged = "";

  logCounters(): void {
    const states: string[] = [];
    for (const entry of this.ww?.voice?.peers?.values?.() ?? []) { const pc = entry.pc ?? entry.connection; states.push(String(pc?.connectionState) + "/" + String(pc?.iceConnectionState) + "/" + String(pc?.signalingState)); }
    const key = String(this.sent) + ":" + String(this.received) + states.join(",");
    if (key === this.lastLogged) return;
    this.lastLogged = key;
    this.logger.info("zellous voice media", { sent: this.sent, received: this.received, peers: this.ww?.voice?.peers?.size ?? null, states });
  }

  mediaCounters(): { sent: number; received: number } {
    return { sent: this.sent, received: this.received };
  }

  private session(): any {
    if (!this.ww) {
      this.ww = createNodeWireweave(this.config, { secretKey: voiceBridgeKey(this.config), stateSubdir: "voice-bridge", relays: this.config.nostrRelays });
    }
    const onAudioTrack = (info: { peerPubkey: string; track: any }) => {
      this.logger.info("zellous voice peer track", { peer: info.peerPubkey.slice(0, 8) });
      info.track.onReceiveRtp.subscribe((packet: any) => {
        const payload: Buffer | undefined = packet?.payload;
        if (!payload || payload.length === 0) return;
        this.received += 1;
        this.onOpus(info.peerPubkey, Buffer.from(payload));
      });
    };
    const voice = this.ww.ensureVoice({ serverId: this.serverId, displayName: "Discord bridge", onAudioTrack, onVideoTrack: null });
    voice.setPttMode(false);
    voice.addEventListener("dbg", (event: any) => {
      const detail = event.detail ?? {};
      if (detail.k === "ice" || detail.k === "connect" || detail.k === "answer-fail" || detail.k === "ice-add-fail" || detail.k === "signal-drop") this.logger.info("zellous voice dbg", { k: detail.k, state: detail.state ?? null, peer: detail.peer ?? null, err: detail.err ?? detail.why ?? null });
    });
    voice.addEventListener("error", (event: any) => { this.logger.warn("zellous voice error", { message: String(event.detail?.message ?? "") }); });
    voice.createPeerConnection = (configuration: Record<string, unknown>) => {
      const pc = new (globalThis as any).RTCPeerConnection({ ...configuration, iceCandidatePoolSize: 0 });
      const plain = (original: (...args: unknown[]) => Promise<any>) => async (...args: unknown[]) => { const description = await original.apply(pc, args); return { type: description.type, sdp: description.sdp }; };
      pc.createOffer = plain(pc.createOffer);
      pc.createAnswer = plain(pc.createAnswer);
      return pc;
    };
    return voice;
  }

  join(channelName: string): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.channel === channelName) return;
      if (this.channel) { this.logger.warn("zellous voice bridge already serves another channel", { active: this.channel, requested: channelName }); return; }
      await this.session().connect(channelName, { displayName: "Discord bridge" });
      this.channel = channelName;
      this.logger.info("zellous voice bridge joined", { channel: channelName, pubkey: voiceBridgePubkey(this.config) });
    }).catch((error: unknown) => { this.logger.error("zellous voice bridge join failed", { channel: channelName, message: error instanceof Error ? error.message : String(error) }); });
    return this.chain;
  }

  leave(channelName: string): Promise<void> {
    this.chain = this.chain.then(async () => {
      if (this.channel !== channelName) return;
      await this.ww.voice.disconnect();
      this.channel = null;
      this.logger.info("zellous voice bridge left", { channel: channelName });
    }).catch((error: unknown) => { this.logger.error("zellous voice bridge leave failed", { channel: channelName, message: error instanceof Error ? error.message : String(error) }); });
    return this.chain;
  }

  state(): ZellousVoiceState {
    return { channel: this.channel, connected: this.channel !== null, pubkey: voiceBridgePubkey(this.config), relays: this.config.nostrRelays.length };
  }

  async close(): Promise<void> {
    if (this.channel) await this.leave(this.channel);
    if (this.ww) this.ww.pool.disconnect();
    this.ww = null;
  }
}
