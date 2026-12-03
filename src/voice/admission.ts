import type { PresenceTransition } from "./presence.js";
import type { BlockReason } from "./moderation.js";
import type { MetricSample } from "../observability.js";

export interface AdmissionBar {
  presence(pubkey: string, action: string, at: number): void;
  voiceBar(pubkey: string, channel: string): Promise<BlockReason | null>;
  voiceBarNow(pubkey: string, channel: string): BlockReason | null;
}

interface Entry {
  join: PresenceTransition;
  decided: boolean;
  admitted: boolean;
  reason: BlockReason | null;
}

export class VoiceAdmission {
  private readonly entries = new Map<string, Entry>();
  refused = 0;

  constructor(private readonly bar: AdmissionBar, private readonly emit: (transition: PresenceTransition) => void, private readonly report: (pubkey: string, channel: string, reason: BlockReason | null) => void) {}

  apply(transition: PresenceTransition): void {
    const key = transition.pubkey + ":" + transition.room.roomId;
    const known = this.entries.get(key);
    if (transition.kind === "leave") {
      this.entries.delete(key);
      if (known?.admitted) this.emit(transition);
      return;
    }
    if (known) return;
    const entry: Entry = { join: transition, decided: false, admitted: false, reason: null };
    this.entries.set(key, entry);
    void this.bar.voiceBar(transition.pubkey, transition.room.channelName).then(() => {
      if (this.entries.get(key) !== entry) return;
      entry.decided = true;
      this.settle(entry);
    });
  }

  sweep(): void {
    for (const entry of this.entries.values()) if (entry.decided) this.settle(entry);
  }

  private settle(entry: Entry): void {
    const { pubkey, room } = entry.join;
    const reason = this.bar.voiceBarNow(pubkey, room.channelName);
    if (reason !== entry.reason) {
      entry.reason = reason;
      if (reason) this.refused += 1;
      this.report(pubkey, room.channelName, reason);
    }
    if (entry.admitted === (reason === null)) return;
    entry.admitted = reason === null;
    this.emit({ kind: entry.admitted ? "join" : "leave", pubkey, room });
  }

  held(): Array<{ pubkey: string; channel: string; reason: BlockReason }> {
    return [...this.entries.values()].flatMap((entry) => (entry.reason ? [{ pubkey: entry.join.pubkey, channel: entry.join.room.channelName, reason: entry.reason }] : []));
  }

  samples(): MetricSample[] {
    return [
      { name: "bridge.moderation.voice_presence_refused", value: this.refused, kind: "counter" },
      { name: "bridge.moderation.voice_presence_held", value: this.held().length, kind: "gauge" }
    ];
  }

  clear(): void {
    this.entries.clear();
  }
}
