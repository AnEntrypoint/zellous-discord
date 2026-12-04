import { policy, type PolicyStateLike } from "wireweave";
import type { MetricSample } from "../observability.js";

const PER_AUTHOR = 100;
const AUTHORS = 5000;
export type PacingSlots = Record<string, Array<[string, number]>>;

export interface PacingMemory {
  read(): PacingSlots;
  write(slots: PacingSlots): void;
}

export const RULES_FIRST_READ_WAIT_MS = 120000;

export interface Said {
  id: string;
  at: number;
  content: string;
}

export interface Spoken extends Said {
  pubkey: string;
  channel: string;
}

export interface Judging {
  paced: boolean;
  keepRefused: boolean;
}

export class AuthorHistory {
  private readonly slots = new Map<string, Array<{ id: string; at: number }>>();

  constructor(private readonly memory?: PacingMemory) {
    for (const [slot, items] of Object.entries(memory?.read() ?? {})) this.slots.set(slot, items.map(([id, at]) => ({ id, at })));
  }

  judge(state: PolicyStateLike, spoken: Spoken, how: Judging): string | null {
    const slot = spoken.pubkey + "|" + spoken.channel;
    const kept = (this.slots.get(slot) ?? []).filter((item) => item.id !== spoken.id);
    const earlier = kept.filter((item) => item.at <= spoken.at).map((item) => item.at);
    const reason = (how.paced ? this.tooSoon(state, spoken, earlier) : null) ?? this.automod(state, spoken, earlier);
    if (how.paced && (reason === null || how.keepRefused)) {
      this.slots.delete(slot);
      this.slots.set(slot, [...kept, { id: spoken.id, at: spoken.at }].slice(-PER_AUTHOR));
      if (this.slots.size > AUTHORS) this.slots.delete(this.slots.keys().next().value as string);
      this.keep(state, spoken.at);
    }
    return reason;
  }

  botOverRate(state: PolicyStateLike, spoken: Spoken, goodAsOf: number | null): boolean {
    const slot = "bot|" + spoken.pubkey + "|" + spoken.channel;
    const posted = [...(this.slots.get(slot) ?? []).filter((item) => item.id !== spoken.id), { id: spoken.id, at: spoken.at }].slice(-PER_AUTHOR);
    const hidden = policy.botHidden(state, spoken.channel, posted.map((item) => ({ id: item.id, userId: spoken.pubkey, timestamp: item.at * 1000 })), { goodAsOf });
    this.slots.delete(slot);
    this.slots.set(slot, posted);
    if (this.slots.size > AUTHORS) this.slots.delete(this.slots.keys().next().value as string);
    this.keep(state, spoken.at);
    return hidden.has(spoken.id);
  }

  private keep(state: PolicyStateLike, at: number): void {
    if (!this.memory || !(state.rules.slowmode?.size || state.rules.automod?.burst || state.bots?.size)) return;
    const kept: PacingSlots = {};
    for (const [slot, items] of this.slots) {
      const recent = items.filter((item) => item.at > at - policy.SLOWMODE_MAX_S);
      if (recent.length) kept[slot] = recent.map((item): [string, number] => [item.id, item.at]);
    }
    this.memory.write(kept);
  }

  private tooSoon(state: PolicyStateLike, spoken: Spoken, earlier: number[]): string | null {
    const set = policy.slowmodeOf(state, spoken.channel);
    if (!set || earlier.length === 0) return null;
    const last = Math.max(...earlier);
    if (last < set.since || spoken.at - last >= set.seconds) return null;
    return policy.slowmodeFor(state, spoken.pubkey, spoken.channel) > 0 ? "slowmode" : null;
  }

  private automod(state: PolicyStateLike, spoken: Spoken, recent: number[]): string | null {
    const rule = policy.automodRule(state, { pubkey: spoken.pubkey, content: spoken.content, at: spoken.at, channel: spoken.channel, recent });
    return rule && state.rules.automod?.action !== "flag" ? "automod-" + rule : null;
  }
}

export function removedFromVoice(reason: string): boolean {
  return reason === "kicked" || reason === "not-admitted";
}

export type ZellousRoute = "message" | "reaction" | "typing" | "forum-post" | "forum-reply";

const PERMISSION: Record<ZellousRoute, string> = { message: "send", reaction: "react", typing: "send", "forum-post": "thread", "forum-reply": "send" };

export interface ZellousEventLike {
  id?: unknown;
  pubkey?: unknown;
  created_at?: unknown;
  content?: unknown;
  tags?: unknown;
}

export interface ZellousRulesPorts {
  serverId: string;
  state(): PolicyStateLike;
  read(): boolean;
  goodAsOf?(): number | null;
  blocked(pubkey: string, route: ZellousRoute, reason: string): void;
  now?: () => number;
  waitMs?: number;
  memory?: PacingMemory;
}

export class ZellousRules {
  private readonly startedAt = Date.now();
  private readonly history: AuthorHistory;
  private readonly counts = new Map<string, number>();
  withheld = 0;
  judgedUnread = 0;

  constructor(private readonly ports: ZellousRulesPorts) {
    this.history = new AuthorHistory(ports.memory);
  }

  async settled(): Promise<void> {
    const deadline = this.startedAt + (this.ports.waitMs ?? RULES_FIRST_READ_WAIT_MS);
    while (!this.ports.read() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  }

  refused(event: ZellousEventLike, channelId: string, route: ZellousRoute): string | null {
    const pubkey = String(event.pubkey ?? "");
    const channel = "room-" + channelId;
    const now = Math.floor((this.ports.now?.() ?? Date.now()) / 1000);
    const at = Number(event.created_at ?? now);
    const tags = Array.isArray(event.tags) ? event.tags as string[][] : [];
    const state = this.ports.state();
    if (!this.ports.read()) this.judgedUnread += 1;
    let reason = state.bots?.has(pubkey) ? this.bot(state, { pubkey, channel, id: String(event.id ?? ""), at, content: String(event.content ?? "") }, route, tags.some((tag) => tag[0] === "edit")) : null;
    reason ??= this.barred(state, pubkey, channel, PERMISSION[route], at);
    if (reason === null && tags.some((tag) => tag[0] === "imeta")) reason = this.barred(state, pubkey, channel, "upload", at);
    if (reason === null && route === "message" && policy.workMissing(state, pubkey, channel, String(event.id ?? ""), at)) reason = "proof-of-work";
    if (reason === null && route !== "reaction" && route !== "typing") {
      const edit = tags.some((tag) => tag[0] === "edit");
      reason = this.history.judge(state, { pubkey, channel, id: String(event.id ?? ""), at, content: String(event.content ?? "") }, { paced: route === "message" && !edit, keepRefused: true });
    }
    if (reason !== null && route !== "typing") {
      this.withheld += 1;
      this.counts.set(reason, (this.counts.get(reason) ?? 0) + 1);
      this.ports.blocked(pubkey, route, reason);
    }
    return reason;
  }

  private bot(state: PolicyStateLike, spoken: Spoken, route: ZellousRoute, edit: boolean): string | null {
    if (route === "reaction" || route === "typing") return "bot-post-only";
    const goodAsOf = this.ports.goodAsOf?.() ?? null;
    const overRate = !edit && this.history.botOverRate(state, spoken, goodAsOf);
    if (!policy.botBridged(state, spoken.pubkey, spoken.channel, spoken.at)) return "bot-not-bridged";
    if (!policy.botAllows(state, spoken.pubkey, spoken.channel, spoken.at, { goodAsOf })) return "bot-not-granted";
    return overRate ? "bot-rate" : null;
  }

  private barred(state: PolicyStateLike, subject: string, channel: string, permission: string, at: number): string | null {
    const since = policy.deniedSince({ state, subject, permission, channel });
    if (since === null || at < since) return null;
    const verdict = policy.decide({ state, subject, permission, channel });
    return verdict.allow ? "missing-permission" : verdict.reason;
  }

  report(): { withheld: number; byReason: Record<string, number>; judgedUnread: number } {
    return { withheld: this.withheld, byReason: Object.fromEntries(this.counts), judgedUnread: this.judgedUnread };
  }

  samples(): MetricSample[] {
    return [
      { name: "bridge.moderation.zellous_rules_withheld", value: this.withheld, kind: "counter" },
      { name: "bridge.moderation.zellous_rules_judged_unread", value: this.judgedUnread, kind: "counter" }
    ];
  }
}
