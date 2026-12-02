export const NEW_RELAY_KEYFRAME_MS = 6000;
export const KEYFRAME_RETRY_MS = 1000;
export const KEYFRAME_GAP_MS = 500;
export const WANT_REPEAT_MS = 5000;
const VIDEO_FEED = "#v";

interface Subscribable {
  subscribe(listener: () => void): unknown;
}

export interface ForwardTrack {
  ssrc?: number;
}

export interface ForwardReceiver {
  track?: ForwardTrack | null;
  tracks?: ForwardTrack[];
  sendRtcpPLI(ssrc: number): unknown;
}

export interface ForwardPeer {
  pc?: { connectionState?: string; getTransceivers?(): unknown[] } | null;
  videoOn?: boolean;
  videoWant?: string;
  remoteVideoTrack?: ForwardTrack | null;
  relays?: Map<string, { tx: unknown }>;
}

export interface ForwardVoice {
  sfu?: { hub?: string | null };
  peers?: Map<string, ForwardPeer>;
  _dcSendJSON?(peer: ForwardPeer, message: Record<string, unknown>): unknown;
}

export interface ForwardingState {
  bridgeIsHub: boolean;
  videoSources: number;
  videoRelays: number;
  keyframeRequests: number;
  lowRequests: number;
}

export type VideoWant = "low" | "auto" | "high";

export function wantFor(viewers: ForwardPeer[]): VideoWant {
  if (viewers.some((viewer) => viewer.videoWant === "high")) return "high";
  return viewers.every((viewer) => viewer.videoWant === "low") ? "low" : "auto";
}

export class HubForwarding {
  private readonly hooked = new WeakMap<object, number>();
  private readonly asked = new WeakMap<ForwardPeer, number>();
  private readonly sent = new WeakMap<ForwardPeer, { q: string; at: number }>();
  keyframeRequests = 0;
  lowRequests = 0;
  failures = 0;

  constructor(private readonly voice: () => ForwardVoice | null, private readonly self: string, private readonly clock: () => number = Date.now) {}

  tick(): void {
    const voice = this.voice();
    if (!voice?.peers) return;
    const hub = voice.sfu?.hub ?? null;
    if (hub !== this.self) {
      for (const [pubkey, peer] of voice.peers) if (pubkey === hub || !hub) this.want(voice, peer, "low");
      return;
    }
    for (const [sourceKey, source] of voice.peers) {
      const viewers: ForwardPeer[] = [];
      for (const [targetKey, target] of voice.peers) {
        const relay = targetKey === sourceKey ? undefined : target.relays?.get(sourceKey + VIDEO_FEED);
        if (!relay) continue;
        viewers.push(target);
        this.keepKeyframes(relay.tx, source);
      }
      if (source.videoOn || viewers.length > 0) this.want(voice, source, wantFor(viewers));
    }
  }

  state(): ForwardingState {
    const voice = this.voice();
    const bridgeIsHub = voice?.sfu?.hub === this.self;
    let videoSources = 0;
    let videoRelays = 0;
    for (const peer of voice?.peers?.values() ?? []) {
      if (peer.videoOn) videoSources += 1;
      for (const key of peer.relays?.keys() ?? []) if (key.endsWith(VIDEO_FEED)) videoRelays += 1;
    }
    return { bridgeIsHub, videoSources, videoRelays, keyframeRequests: this.keyframeRequests, lowRequests: this.lowRequests };
  }

  private want(voice: ForwardVoice, peer: ForwardPeer, q: VideoWant): void {
    const now = this.clock();
    const last = this.sent.get(peer);
    if (!last && q === "auto") return;
    if (last && last.q === q && now - last.at < WANT_REPEAT_MS) return;
    if (peer.pc?.connectionState !== "connected" || !voice._dcSendJSON) return;
    voice._dcSendJSON(peer, { type: "video-want", q });
    if (q === "low" && last?.q !== "low") this.lowRequests += 1;
    this.sent.set(peer, { q, at: now });
  }

  private keepKeyframes(transceiver: unknown, source: ForwardPeer): void {
    const sender = (transceiver as { sender?: { onPictureLossIndication?: Subscribable; onFullIntraRequest?: Subscribable } } | null)?.sender;
    if (!sender) return;
    const now = this.clock();
    let since = this.hooked.get(sender);
    if (since === undefined) {
      since = now;
      this.hooked.set(sender, now);
      sender.onPictureLossIndication?.subscribe(() => this.keyframe(source));
      sender.onFullIntraRequest?.subscribe(() => this.keyframe(source));
    }
    if (now - since < NEW_RELAY_KEYFRAME_MS && now - (this.asked.get(source) ?? -KEYFRAME_RETRY_MS) >= KEYFRAME_RETRY_MS) this.keyframe(source);
  }

  private keyframe(source: ForwardPeer): void {
    const now = this.clock();
    if (now - (this.asked.get(source) ?? -KEYFRAME_GAP_MS) < KEYFRAME_GAP_MS) return;
    const track = source.remoteVideoTrack;
    if (!track?.ssrc) return;
    const receivers = (source.pc?.getTransceivers?.() ?? []).map((item) => (item as { receiver?: ForwardReceiver }).receiver);
    const receiver = receivers.find((item) => item && (item.track === track || item.tracks?.includes(track)));
    if (!receiver) return;
    this.asked.set(source, now);
    this.keyframeRequests += 1;
    Promise.resolve(receiver.sendRtcpPLI(track.ssrc)).catch(() => { this.failures += 1; });
  }
}
