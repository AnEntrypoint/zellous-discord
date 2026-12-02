import { nip19 } from "nostr-tools";
import { hintFromMember, profileFromParts, type DiscordMemberBody } from "./profile.js";

export interface DirectoryMember {
  id: string;
  names: string[];
  pubkey: string;
}

export interface MentionTag {
  pubkey: string;
  name: string;
}

export interface MentionRequest {
  tags: MentionTag[];
  reply: boolean;
  author: string;
  bridgePubkeys?: string[];
}

export interface MentionResult {
  content: string;
  users: string[];
}

export const MENTION_LIMIT = 20;
export const MENTION_MARK = "mention";
const MAX_NAME = 64;
const LEAD = /[\s([{"'\u201c\u2018*_~|>]/;
const PAGE_SIZE = 1000;
const PAGE_CAP = 30;
const TTL_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const PUBKEY = /^[0-9a-f]{64}$/;
const SKIPPED = /(```[\s\S]*?```|`[^`\n]*`|https?:\/\/\S+)/;
const WORD = /[\p{L}\p{N}_]/u;
const NEVER = new Set(["everyone", "here"]);

export function linkedPubkeys(map: Map<string, string>, userId: string): string[] {
  return [...map].filter(([alias, id]) => id === userId && PUBKEY.test(alias)).map(([alias]) => alias);
}

interface Named {
  any: Set<string>;
  display: Set<string>;
}

const cleanName = (name: string): string => name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_NAME);

export function mentionTagsOf(tags: string[][]): MentionTag[] {
  return tags.filter((tag) => tag[0] === "p" && tag[3] === MENTION_MARK && PUBKEY.test(tag[1] ?? "") && cleanName(tag[4] ?? "")).map((tag) => ({ pubkey: tag[1], name: cleanName(tag[4]) })).slice(0, MENTION_LIMIT);
}

export function mentionTag(pubkey: string, name: string): string[] {
  return ["p", pubkey, "", MENTION_MARK, cleanName(name)];
}

function nameIndex(members: DirectoryMember[], map: Map<string, string>, tagged: Map<string, Set<string>>): Array<[string, Named]> {
  const index = new Map<string, Named>();
  const add = (raw: string, id: string, display: boolean) => {
    const name = raw.trim().toLowerCase();
    if (!name || NEVER.has(name)) return;
    const entry = index.get(name) ?? { any: new Set<string>(), display: new Set<string>() };
    entry.any.add(id);
    if (display) entry.display.add(id);
    index.set(name, entry);
  };
  for (const member of members) member.names.forEach((name, position) => add(name, member.id, position === 0));
  for (const [alias, id] of map) {
    if (PUBKEY.test(alias) || NEVER.has(alias)) continue;
    index.set(alias, { any: new Set([id]), display: new Set([id]) });
  }
  for (const [name, ids] of tagged) index.set(name, { any: ids, display: ids });
  return [...index].sort((a, b) => b[0].length - a[0].length);
}

function choose(named: Named): string | null {
  for (const pool of [[...named.any], [...named.display]]) if (pool.length === 1) return pool[0];
  return null;
}

function endsName(text: string, at: number): boolean {
  const next = text[at] ?? "";
  if (WORD.test(next)) return false;
  return !((next === "." || next === "-") && WORD.test(text[at + 1] ?? ""));
}

export function resolveMentions(content: string, request: MentionRequest, members: DirectoryMember[], map: Map<string, string> = new Map()): MentionResult {
  const byPubkey = new Map(members.map((member) => [member.pubkey, member.id]));
  for (const [alias, id] of map) if (PUBKEY.test(alias)) byPubkey.set(alias, id);
  const bridge = new Set(request.bridgePubkeys ?? []);
  const claimed = new Map<string, Set<string>>();
  for (const tag of request.tags) {
    const id = byPubkey.get(tag.pubkey);
    if (!id && bridge.has(tag.pubkey)) continue;
    const name = tag.name.toLowerCase();
    if (NEVER.has(name)) continue;
    const ids = claimed.get(name) ?? new Set<string>();
    if (id) ids.add(id);
    claimed.set(name, ids);
  }
  const tagged = new Set(request.tags.filter((tag) => tag.pubkey !== request.author).map((tag) => byPubkey.get(tag.pubkey)).filter((id): id is string => Boolean(id)));
  const index = nameIndex(members, map, claimed);
  const users = new Set<string>();
  const ping = (id: string): string | null => {
    if (!users.has(id) && users.size >= MENTION_LIMIT) return null;
    users.add(id);
    return "<@" + id + ">";
  };
  const named = (text: string): string => {
    let out = "";
    let from = 0;
    for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
      if (at < from || (at > 0 && !LEAD.test(text[at - 1]))) continue;
      const found = index.find(([name]) => text.slice(at + 1, at + 1 + name.length).toLowerCase() === name && endsName(text, at + 1 + name.length));
      if (!found) continue;
      const id = choose(found[1]);
      const mention = id ? ping(id) : null;
      if (!mention) continue;
      out += text.slice(from, at) + mention;
      from = at + 1 + found[0].length;
    }
    return out + text.slice(from);
  };
  const references = (text: string): string => text.replace(/(?:nostr:|@)(npub1[02-9ac-hj-np-z]{58})/g, (all, npub: string) => {
    try {
      const decoded = nip19.decode(npub);
      const id = decoded.type === "npub" ? byPubkey.get(decoded.data) : undefined;
      return (id && ping(id)) || all;
    } catch {
      return all;
    }
  });
  let out = content.split(SKIPPED).map((part, position) => (position % 2 === 1 ? part : named(references(part)))).join("");
  if (!request.reply) {
    const missing = [...tagged].filter((id) => !users.has(id)).map(ping).filter((mention): mention is string => mention !== null);
    if (missing.length > 0) out = [out, missing.join(" ")].filter(Boolean).join(" ");
  }
  return { content: out, users: [...users] };
}

export class MemberDirectory {
  private members: DirectoryMember[] = [];
  private loadedAt = 0;
  private attemptedAt = 0;
  private loading: Promise<void> | null = null;
  failures = 0;

  constructor(private readonly guildId: string, private readonly page: (after: string) => Promise<DiscordMemberBody[]>, private readonly pubkeyOf: (userId: string) => string, private readonly warn: (message: string) => void = () => undefined, private readonly now: () => number = Date.now) {}

  private async load(): Promise<void> {
    const found: DirectoryMember[] = [];
    let after = "0";
    for (let index = 0; index < PAGE_CAP; index += 1) {
      const batch = await this.page(after);
      for (const body of batch) {
        const id = String(body.user?.id ?? "");
        if (!id) continue;
        const hint = hintFromMember(body);
        const names = [profileFromParts(this.guildId, id, hint).name, hint.globalName, hint.username].filter((name): name is string => Boolean(name));
        found.push({ id, names: [...new Set(names)], pubkey: this.pubkeyOf(id) });
        after = id;
      }
      if (batch.length < PAGE_SIZE) break;
    }
    this.members = found;
    this.loadedAt = this.now();
  }

  async list(): Promise<DirectoryMember[]> {
    const now = this.now();
    if (now - this.loadedAt >= TTL_MS && now - this.attemptedAt >= RETRY_MS) {
      this.attemptedAt = now;
      this.loading = this.load().catch((error: unknown) => { this.failures += 1; this.warn(error instanceof Error ? error.message : String(error)); }).finally(() => { this.loading = null; });
    }
    if (this.loading) await this.loading;
    return this.members;
  }

  invalidate(): void {
    this.loadedAt = 0;
    this.attemptedAt = 0;
  }
}
