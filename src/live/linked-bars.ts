import { nip19 } from "nostr-tools";
import type { MetricSample } from "../observability.js";
import type { ServerBar } from "./text-moderation.js";

export const LINKED_REFRESH_MS = 60000;
export const LINKED_FIRST_WAIT_MS = 5000;
const PUBKEY = /^[0-9a-f]{64}$/;

export interface DiscordAnswer {
  status: number;
  body: unknown;
}

export interface LinkedBarPorts {
  guildId: string;
  accounts: Map<string, string[]>;
  get(path: string): Promise<DiscordAnswer>;
  now?: () => number;
  refreshMs?: number;
  firstWaitMs?: number;
  changed?(): void;
  report?(discordId: string, state: ServerBar): void;
}

interface Account {
  timeoutUntil: number | null;
  banned: boolean | null;
  said: ServerBar;
}

export interface LinkedBarView {
  accounts: number;
  keys: number;
  banReads: "ok" | "forbidden" | "unread";
  unread: number;
  barred: Array<{ discordId: string; reason: "banned" | "timed-out" }>;
  withheld: number;
}

export function linkedAccountMap(mentionMap: Map<string, string>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [alias, discordId] of mentionMap) {
    let key = PUBKEY.test(alias) ? alias : "";
    if (!key && alias.startsWith("npub1")) {
      try {
        const decoded = nip19.decode(alias);
        if (decoded.type === "npub") key = decoded.data as string;
      } catch { key = ""; }
    }
    if (!key) continue;
    const ids = out.get(key) ?? [];
    if (!ids.includes(discordId)) ids.push(discordId);
    out.set(key, ids);
  }
  return out;
}

export class LinkedBars {
  private readonly accounts = new Map<string, Account>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: Promise<void> | null = null;
  private running: Promise<void> | null = null;
  private banReads: LinkedBarView["banReads"] = "unread";
  withheld = 0;

  constructor(private readonly ports: LinkedBarPorts) {
    this.now = ports.now ?? Date.now;
    for (const ids of ports.accounts.values()) for (const id of ids) this.accounts.set(id, { timeoutUntil: null, banned: null, said: null });
  }

  start(): void {
    if (this.timer) return;
    this.first = this.refresh();
    this.timer = setInterval(() => { void this.refresh(); }, this.ports.refreshMs ?? LINKED_REFRESH_MS);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  linked(pubkey: string): boolean {
    return this.ports.accounts.has(pubkey);
  }

  async settled(): Promise<void> {
    if (!this.first) return;
    let guard: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([this.first, new Promise<void>((done) => { guard = setTimeout(done, this.ports.firstWaitMs ?? LINKED_FIRST_WAIT_MS); guard.unref?.(); })]);
    if (guard) clearTimeout(guard);
  }

  refresh(): Promise<void> {
    this.running ??= this.readAll().finally(() => { this.running = null; });
    return this.running;
  }

  private async ask(path: string): Promise<DiscordAnswer> {
    try { return await this.ports.get(path); } catch { return { status: 0, body: null }; }
  }

  private async readAll(): Promise<void> {
    const guild = "/guilds/" + this.ports.guildId;
    if (this.accounts.size === 0) { this.noteBanRead((await this.ask(guild + "/bans?limit=1")).status); return; }
    for (const [id, account] of this.accounts) {
      const member = await this.ask(guild + "/members/" + id);
      if (member.status === 200) {
        const until = Date.parse(String((member.body as { communication_disabled_until?: unknown } | null)?.communication_disabled_until ?? ""));
        account.timeoutUntil = Number.isFinite(until) ? until : 0;
      } else if (member.status === 404) account.timeoutUntil = 0;
      const ban = await this.ask(guild + "/bans/" + id);
      this.noteBanRead(ban.status);
      if (ban.status === 200) account.banned = true;
      else if (ban.status === 404) account.banned = false;
      this.settle(id, account);
    }
  }

  private noteBanRead(status: number): void {
    if (status === 200 || status === 404) this.banReads = "ok";
    else if (status === 403) this.banReads = "forbidden";
  }

  banEvent(discordId: string, banned: boolean): void {
    const account = this.accounts.get(discordId);
    if (!account) return;
    account.banned = banned;
    this.settle(discordId, account);
  }

  memberEvent(discordId: string, timeoutUntil: number | null): void {
    const account = this.accounts.get(discordId);
    if (!account) return;
    account.timeoutUntil = timeoutUntil ?? 0;
    this.settle(discordId, account);
  }

  private stateOf(account: Account): ServerBar {
    if (account.banned) return "banned";
    return account.timeoutUntil !== null && account.timeoutUntil > this.now() ? "timed-out" : null;
  }

  private settle(discordId: string, account: Account): void {
    const state = this.stateOf(account);
    if (state === account.said) return;
    account.said = state;
    this.ports.report?.(discordId, state);
    this.ports.changed?.();
  }

  bar(pubkey: string): ServerBar {
    let found: ServerBar = null;
    for (const id of this.ports.accounts.get(pubkey) ?? []) {
      const account = this.accounts.get(id);
      const state = account ? this.stateOf(account) : null;
      if (state === "banned") return state;
      found ??= state;
    }
    return found;
  }

  private unread(): number {
    return [...this.accounts.values()].filter((account) => account.timeoutUntil === null).length;
  }

  features(): string[] {
    if (this.accounts.size === 0) return [];
    return [...(this.unread() > 0 ? ["linked-bans-unread"] : []), ...(this.banReads === "forbidden" ? ["linked-bans-need-ban-members"] : [])];
  }

  view(): LinkedBarView {
    const barred: LinkedBarView["barred"] = [];
    for (const [discordId, account] of this.accounts) {
      const reason = this.stateOf(account);
      if (reason) barred.push({ discordId, reason });
    }
    return { accounts: this.accounts.size, keys: this.ports.accounts.size, banReads: this.banReads, unread: this.unread(), barred, withheld: this.withheld };
  }

  samples(): MetricSample[] {
    const view = this.view();
    return [
      { name: "bridge.moderation.linked_accounts", value: view.accounts, kind: "gauge" },
      { name: "bridge.moderation.linked_barred", value: view.barred.length, kind: "gauge" },
      { name: "bridge.moderation.linked_withheld", value: view.withheld, kind: "counter" },
      { name: "bridge.moderation.linked_ban_reads_forbidden", value: view.banReads === "forbidden" ? 1 : 0, kind: "gauge" }
    ];
  }
}
