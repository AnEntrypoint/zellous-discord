import type { PolicyStoreLike } from "wireweave";
import type { MetricSample } from "../observability.js";

export type AuthorRoute = "message" | "edit" | "reaction" | "typing" | "forum-post" | "forum-reply";

const PERMISSION: Record<AuthorRoute, string> = { message: "send", edit: "send", reaction: "react", typing: "send", "forum-post": "thread", "forum-reply": "send" };
export const AUTHOR_FIRST_READ_WAIT_MS = 8000;

export interface DiscordAuthorBar {
  settled(): Promise<void>;
  refused(pubkey: string, channelId: string, route: AuthorRoute, atSec?: number): string | null;
}

export interface DiscordAuthorPorts {
  serverId: string;
  store: Pick<PolicyStoreLike, "decide">;
  read(): boolean;
  blocked(pubkey: string, route: AuthorRoute, reason: string): void;
  pace?(pubkey: string, channel: string): { seconds: number; since: number } | null;
  waitMs?: number;
}

export class DiscordAuthors implements DiscordAuthorBar {
  private readonly startedAt = Date.now();
  private readonly counts = new Map<string, number>();
  private readonly posted = new Map<string, number>();
  withheld = 0;
  judgedUnread = 0;

  constructor(private readonly ports: DiscordAuthorPorts) {}

  async settled(): Promise<void> {
    const deadline = this.startedAt + (this.ports.waitMs ?? AUTHOR_FIRST_READ_WAIT_MS);
    while (!this.ports.read() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  }

  refused(pubkey: string, channelId: string, route: AuthorRoute, atSec?: number): string | null {
    const channel = "room-" + channelId;
    const verdict = this.ports.store.decide(this.ports.serverId, pubkey, PERMISSION[route], { channel });
    if (!this.ports.read()) this.judgedUnread += 1;
    const reason = verdict.allow ? (route === "message" && atSec !== undefined ? this.tooSoon(pubkey, channel, atSec) : null) : verdict.reason;
    if (reason !== null && route !== "typing") {
      this.withheld += 1;
      this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
      this.ports.blocked(pubkey, route, reason);
    }
    return reason;
  }

  private tooSoon(pubkey: string, channel: string, atSec: number): string | null {
    const slot = pubkey + "|" + channel;
    const last = this.posted.get(slot);
    const set = this.ports.pace?.(pubkey, channel) ?? null;
    if (set && last !== undefined && last >= set.since && atSec >= last && atSec - last < set.seconds) return "slowmode";
    this.posted.delete(slot);
    this.posted.set(slot, Math.max(atSec, last ?? atSec));
    if (this.posted.size > 5000) this.posted.delete(this.posted.keys().next().value as string);
    return null;
  }

  report(): { withheld: number; byReason: Record<string, number>; judgedUnread: number } {
    return { withheld: this.withheld, byReason: Object.fromEntries(this.counts), judgedUnread: this.judgedUnread };
  }

  samples(): MetricSample[] {
    return [
      { name: "bridge.moderation.discord_withheld", value: this.withheld, kind: "counter" },
      { name: "bridge.moderation.discord_judged_unread", value: this.judgedUnread, kind: "counter" }
    ];
  }
}
