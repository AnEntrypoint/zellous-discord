import { policy, type PolicyStoreLike } from "wireweave";
import type { MetricSample } from "../observability.js";
import { AuthorHistory, RULES_FIRST_READ_WAIT_MS, type PacingMemory, type Said } from "./room-rules.js";

export type AuthorRoute = "message" | "edit" | "reaction" | "typing" | "forum-post" | "forum-reply";

const PERMISSION: Record<AuthorRoute, string> = { message: "send", edit: "send", reaction: "react", typing: "send", "forum-post": "thread", "forum-reply": "send" };

export interface DiscordAuthorBar {
  settled(): Promise<void>;
  prepare(pubkey: string): Promise<void>;
  refused(pubkey: string, channelId: string, route: AuthorRoute, said?: Said): string | null;
}

export interface DiscordAuthorPorts {
  serverId: string;
  store: Pick<PolicyStoreLike, "decide" | "state">;
  read(): boolean;
  blocked(pubkey: string, route: AuthorRoute, reason: string): void;
  admission?: { needed(pubkey: string): boolean; admit(pubkey: string): Promise<boolean> };
  waitMs?: number;
  memory?: PacingMemory;
}

export class DiscordAuthors implements DiscordAuthorBar {
  private readonly startedAt = Date.now();
  private readonly counts = new Map<string, number>();
  private readonly history: AuthorHistory;
  withheld = 0;
  judgedUnread = 0;

  constructor(private readonly ports: DiscordAuthorPorts) {
    this.history = new AuthorHistory(ports.memory);
  }

  async settled(): Promise<void> {
    const deadline = this.startedAt + (this.ports.waitMs ?? RULES_FIRST_READ_WAIT_MS);
    while (!this.ports.read() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  }

  unadmitted(pubkey: string): boolean {
    return this.ports.admission?.needed(pubkey) ?? false;
  }

  async prepare(pubkey: string): Promise<void> {
    await this.settled();
    if (this.unadmitted(pubkey)) await this.ports.admission?.admit(pubkey);
  }

  work(pubkey: string, channelId: string): number {
    return policy.workOwed(this.ports.store.state(this.ports.serverId), pubkey, "room-" + channelId);
  }

  refused(pubkey: string, channelId: string, route: AuthorRoute, said?: Said): string | null {
    const channel = "room-" + channelId;
    const verdict = this.ports.store.decide(this.ports.serverId, pubkey, PERMISSION[route], { channel });
    if (!this.ports.read()) this.judgedUnread += 1;
    const reason = !verdict.allow ? verdict.reason : said ? this.history.judge(this.ports.store.state(this.ports.serverId), { ...said, pubkey, channel }, { paced: route === "message", keepRefused: false }) : null;
    if (reason !== null && route !== "typing") {
      this.withheld += 1;
      this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
      this.ports.blocked(pubkey, route, reason);
    }
    return reason;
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
