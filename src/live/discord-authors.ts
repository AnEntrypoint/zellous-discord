import type { PolicyStoreLike } from "wireweave";
import type { MetricSample } from "../observability.js";

export type AuthorRoute = "message" | "edit" | "reaction" | "typing" | "forum-post" | "forum-reply";

const PERMISSION: Record<AuthorRoute, string> = { message: "send", edit: "send", reaction: "react", typing: "send", "forum-post": "thread", "forum-reply": "send" };
export const AUTHOR_FIRST_READ_WAIT_MS = 8000;

export interface DiscordAuthorBar {
  settled(): Promise<void>;
  refused(pubkey: string, channelId: string, route: AuthorRoute): string | null;
}

export interface DiscordAuthorPorts {
  serverId: string;
  store: Pick<PolicyStoreLike, "decide">;
  read(): boolean;
  blocked(pubkey: string, route: AuthorRoute, reason: string): void;
  waitMs?: number;
}

export class DiscordAuthors implements DiscordAuthorBar {
  private readonly startedAt = Date.now();
  private readonly counts = new Map<string, number>();
  withheld = 0;
  judgedUnread = 0;

  constructor(private readonly ports: DiscordAuthorPorts) {}

  async settled(): Promise<void> {
    const deadline = this.startedAt + (this.ports.waitMs ?? AUTHOR_FIRST_READ_WAIT_MS);
    while (!this.ports.read() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  }

  refused(pubkey: string, channelId: string, route: AuthorRoute): string | null {
    const verdict = this.ports.store.decide(this.ports.serverId, pubkey, PERMISSION[route], { channel: "room-" + channelId });
    if (!this.ports.read()) this.judgedUnread += 1;
    if (verdict.allow) return null;
    if (route !== "typing") {
      this.withheld += 1;
      this.counts.set(verdict.reason, (this.counts.get(verdict.reason) ?? 0) + 1);
      this.ports.blocked(pubkey, route, verdict.reason);
    }
    return verdict.reason;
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
