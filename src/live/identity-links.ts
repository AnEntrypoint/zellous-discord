import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { nip19 } from "nostr-tools";
import { writeFileAtomic } from "../state-files.js";

export const PENDING_MS = 30 * 60 * 1000;
export const CHECK_MS = 15000;
export const IDLE_CHECK_MS = 5 * 60 * 1000;
const PENDING_MAX = 50;
const KEYS_PER_ACCOUNT = 5;
const PUBKEY = /^[0-9a-f]{64}$/;

export interface Link { discordId: string; pubkey: string; at: number }
export interface Pending { discordId: string; pubkey: string; code: string; expires: number }
export interface ProfileEvent { pubkey: string; created_at: number; content: string }

export function keyFrom(text: string): string | null {
  const value = text.trim().replace(/^nostr:/, "");
  if (PUBKEY.test(value)) return value;
  try {
    const decoded = nip19.decode(value);
    return decoded.type === "npub" ? decoded.data : null;
  } catch { return null; }
}

export const unlinkWord = (discordId: string): string => "discord-unlink:" + discordId;

export type Asked = { ok: true; code: string } | { ok: false; reason: "linked" | "too-many" | "busy" };

export class IdentityLinks {
  readonly accounts = new Map<string, string[]>();
  readonly mentions = new Map<string, string>();
  private links: Link[] = [];
  private pending: Pending[] = [];
  private readonly path: string;
  private checkedAt = 0;
  keptWhileBarred = 0;
  barred: (pubkey: string) => unknown = () => null;
  changed: () => void = () => undefined;

  constructor(private readonly stateDir: string, private readonly now: () => number = Date.now) {
    this.path = join(stateDir, "identity-links.json");
    if (existsSync(this.path)) {
      const stored = JSON.parse(readFileSync(this.path, "utf8")) as { links?: Link[]; pending?: Pending[] };
      this.links = (stored.links ?? []).filter((link) => PUBKEY.test(link.pubkey));
      this.pending = stored.pending ?? [];
    }
    this.index();
  }

  private index(): void {
    this.accounts.clear();
    this.mentions.clear();
    for (const link of this.links) {
      this.accounts.set(link.pubkey, [...(this.accounts.get(link.pubkey) ?? []), link.discordId]);
      this.mentions.set(link.pubkey, link.discordId);
    }
  }

  private save(): void {
    mkdirSync(this.stateDir, { recursive: true });
    writeFileAtomic(this.path, JSON.stringify({ links: this.links, pending: this.pending }));
  }

  keysOf(discordId: string): string[] {
    return this.links.filter((link) => link.discordId === discordId).map((link) => link.pubkey);
  }

  ask(discordId: string, pubkey: string): Asked {
    this.expire();
    const mine = this.keysOf(discordId);
    if (mine.includes(pubkey)) return { ok: false, reason: "linked" };
    if (mine.length >= KEYS_PER_ACCOUNT) return { ok: false, reason: "too-many" };
    const others = this.pending.filter((item) => item.discordId !== discordId);
    if (others.length >= PENDING_MAX) return { ok: false, reason: "busy" };
    const code = "discord-link:" + discordId + ":" + randomBytes(6).toString("hex");
    this.pending = [...others, { discordId, pubkey, code, expires: this.now() + PENDING_MS }];
    this.checkedAt = 0;
    this.save();
    return { ok: true, code };
  }

  private expire(): void {
    this.pending = this.pending.filter((item) => item.expires > this.now());
  }

  revoke(discordId: string, pubkey: string | null = null): { removed: number; kept: number } {
    const match = (link: Link): boolean => link.discordId === discordId && (!pubkey || link.pubkey === pubkey);
    const held = this.links.filter((link) => match(link) && this.barred(link.pubkey));
    const going = this.links.filter((link) => match(link) && !held.includes(link));
    this.pending = this.pending.filter((item) => item.discordId !== discordId);
    this.links = this.links.filter((link) => !going.includes(link));
    this.keptWhileBarred += held.length;
    this.index();
    this.save();
    if (going.length) this.changed();
    return { removed: going.length, kept: held.length };
  }

  watched(): string[] {
    this.expire();
    const due = this.pending.length > 0 || this.now() - this.checkedAt >= IDLE_CHECK_MS;
    return due ? [...new Set([...this.pending.map((item) => item.pubkey), ...this.accounts.keys()])] : [];
  }

  read(profiles: ProfileEvent[]): void {
    this.expire();
    this.checkedAt = this.now();
    const newest = new Map<string, ProfileEvent>();
    for (const event of profiles) if (event.created_at > (newest.get(event.pubkey)?.created_at ?? -1)) newest.set(event.pubkey, event);
    for (const [pubkey, event] of newest) {
      for (const link of this.links.filter((item) => item.pubkey === pubkey)) if (event.content.includes(unlinkWord(link.discordId))) this.revoke(link.discordId, pubkey);
      for (const item of this.pending.filter((entry) => entry.pubkey === pubkey && event.content.includes(entry.code))) {
        this.pending = this.pending.filter((entry) => entry !== item);
        this.links = [...this.links, { discordId: item.discordId, pubkey, at: this.now() }];
        this.index();
        this.save();
        this.changed();
      }
    }
  }

  view(): { links: number; pending: number; keptWhileBarred: number } {
    this.expire();
    return { links: this.links.length, pending: this.pending.length, keptWhileBarred: this.keptWhileBarred };
  }
}

const instances = new Map<string, IdentityLinks>();

export function identityLinks(stateDir: string): IdentityLinks {
  const found = instances.get(stateDir) ?? new IdentityLinks(stateDir);
  instances.set(stateDir, found);
  return found;
}
