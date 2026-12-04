import { finalizeEvent, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import type { Filter } from "nostr-tools";

export const TYPING_KIND = 20042;
export const ZELLOUS_TYPING_REPEAT_MS = 4000;
export const DISCORD_TYPING_REPEAT_MS = 8000;
const FRESH_S = 15;
const SUBSCRIPTION = "zdb-typing";

export interface TypingPorts {
  rootFor(channelId: string): string;
  keyFor(userId: string): Uint8Array;
  publish(event: Event): unknown;
  announce(userId: string, name: string, avatarUrl: string | null): void;
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): void;
  unsubscribe(id: string): void;
  post(channelId: string): Promise<void>;
  failed(message: string): void;
  allowed?(pubkey: string, channelId: string): boolean;
  silenced?(pubkey: string, channelId: string): boolean;
}

export interface DiscordTypist {
  userId: string;
  channelId: string;
  name: string;
  avatarUrl: string | null;
}

export class TypingRelay {
  private channels = new Map<string, string>();
  private watched = "";
  private readonly own = new Set<string>();
  private readonly told = new Map<string, number>();
  private readonly posted = new Map<string, number>();
  toZellous = 0;
  toDiscord = 0;

  constructor(private readonly ports: TypingPorts, private readonly now: () => number = Date.now) {}

  watch(channelIds: string[]): void {
    this.channels = new Map(channelIds.map((id) => [this.ports.rootFor(id), id]));
    const key = [...this.channels.keys()].sort().join();
    if (key === this.watched) return;
    this.watched = key;
    this.ports.unsubscribe(SUBSCRIPTION);
    if (this.channels.size === 0) return;
    this.ports.subscribe(SUBSCRIPTION, [{ kinds: [TYPING_KIND], "#e": [...this.channels.keys()], since: Math.floor(this.now() / 1000) - 5 }], (event) => { this.fromZellous(event); });
  }

  fromDiscord(typist: DiscordTypist): boolean {
    const root = this.ports.rootFor(typist.channelId);
    if (!this.channels.has(root)) return false;
    if (this.ports.silenced?.(getPublicKey(this.ports.keyFor(typist.userId)), typist.channelId)) return false;
    const slot = typist.userId + ":" + typist.channelId;
    const at = this.now();
    if (at - (this.told.get(slot) ?? 0) < ZELLOUS_TYPING_REPEAT_MS) return false;
    this.told.set(slot, at);
    const key = this.ports.keyFor(typist.userId);
    this.own.add(getPublicKey(key));
    if (typist.name) this.ports.announce(typist.userId, typist.name, typist.avatarUrl);
    this.ports.publish(finalizeEvent({ kind: TYPING_KIND, created_at: Math.floor(at / 1000), tags: [["e", root, "", "root"]], content: "" }, key));
    this.toZellous += 1;
    return true;
  }

  fromZellous(event: Event): boolean {
    if (event.kind !== TYPING_KIND || this.own.has(event.pubkey)) return false;
    const channelId = this.channels.get(event.tags.find((tag) => tag[0] === "e")?.[1] ?? "");
    const at = this.now();
    if (!channelId || Math.abs(at / 1000 - event.created_at) > FRESH_S || at - (this.posted.get(channelId) ?? 0) < DISCORD_TYPING_REPEAT_MS || !verifyEvent({ ...event }) || this.ports.allowed?.(event.pubkey, channelId) === false) return false;
    this.posted.set(channelId, at);
    this.toDiscord += 1;
    void this.ports.post(channelId).catch((error: unknown) => this.ports.failed(error instanceof Error ? error.message : String(error)));
    return true;
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "bridge.typing_to_zellous", value: this.toZellous, kind: "counter" },
      { name: "bridge.typing_to_discord", value: this.toDiscord, kind: "counter" },
      { name: "bridge.typing_channels", value: this.channels.size, kind: "gauge" }
    ];
  }

  stop(): void {
    this.ports.unsubscribe(SUBSCRIPTION);
    this.watched = "";
  }
}
