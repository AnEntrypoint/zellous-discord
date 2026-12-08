export const SILENT_AFTER_MS = 9000;
export const CONNECT_WITHIN_MS = 35000;
export const PRESENCE_FRESH_MS = 12000;
export const REBUILD_GAP_MS = 10000;
export const REBUILD_GAP_MAX_MS = 60000;

export interface WatchedPeer {
  pc?: { connectionState?: string; dtlsTransports?: Array<{ packetsReceived?: number }> } | null;
}

export interface WatchedVoice {
  peers?: Map<string, WatchedPeer>;
  sfu?: { seen?: Map<string, { at: number }> };
  _closePeer?(pubkey: string, options: { replacing: boolean }): void;
  _maybeConnect?(pubkey: string, force: boolean): void;
}

interface Track {
  pc: object | null;
  since: number;
  packets: number;
  heardAt: number | null;
}

export interface DeadPeer {
  pubkey: string;
  why: "silent" | "never-connected";
  forMs: number;
}

export class DeadSessionWatch {
  private readonly tracked = new Map<string, Track>();
  private readonly backoff = new Map<string, { count: number; notBefore: number }>();
  rebuilds = 0;

  constructor(private readonly voice: () => WatchedVoice | null, private readonly rebuilt: (peer: DeadPeer) => void, private readonly now: () => number = Date.now) {}

  tick(): void {
    const voice = this.voice();
    if (!voice?.peers || !voice._closePeer || !voice._maybeConnect) return;
    const now = this.now();
    for (const pubkey of [...this.tracked.keys()]) if (!voice.peers.has(pubkey)) this.tracked.delete(pubkey);
    for (const [pubkey, peer] of [...voice.peers]) {
      const pc = peer.pc;
      if (!pc) continue;
      const packets = (pc.dtlsTransports ?? []).reduce((sum, transport) => sum + (transport.packetsReceived ?? 0), 0);
      let track = this.tracked.get(pubkey);
      if (!track || track.pc !== pc) {
        track = { pc, since: now, packets, heardAt: null };
        this.tracked.set(pubkey, track);
        continue;
      }
      if (packets > track.packets) {
        track.packets = packets;
        track.heardAt = now;
        if (pc.connectionState === "connected") this.backoff.delete(pubkey);
      }
      const seen = voice.sfu?.seen?.get(pubkey);
      if (!seen || now - seen.at > PRESENCE_FRESH_MS) continue;
      const connected = pc.connectionState === "connected";
      const quietFor = now - (track.heardAt ?? track.since);
      const dead: DeadPeer | null = connected
        ? (quietFor >= SILENT_AFTER_MS ? { pubkey, why: "silent", forMs: quietFor } : null)
        : (quietFor >= CONNECT_WITHIN_MS && now - track.since >= CONNECT_WITHIN_MS ? { pubkey, why: "never-connected", forMs: now - track.since } : null);
      if (!dead) continue;
      const held = this.backoff.get(pubkey);
      if (held && now < held.notBefore) continue;
      const count = (held?.count ?? 0) + 1;
      this.backoff.set(pubkey, { count, notBefore: now + Math.min(REBUILD_GAP_MAX_MS, REBUILD_GAP_MS * 2 ** (count - 1)) });
      this.tracked.delete(pubkey);
      this.rebuilds += 1;
      voice._closePeer(pubkey, { replacing: true });
      voice._maybeConnect(pubkey, true);
      this.rebuilt(dead);
    }
  }
}
