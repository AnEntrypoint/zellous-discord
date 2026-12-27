import type { Event, Filter } from "nostr-tools";
import { policy } from "wireweave";

export const MODERATION_KIND = 30078;
export const KICK_HOLD_S = 10;
export const MODERATION_WAIT_MS = 1500;
export const MODERATION_NAMESPACES = ["vmod", "kick", "ban", "unban", "timeout"] as const;

type Namespace = (typeof MODERATION_NAMESPACES)[number] | "move";

export type MayModerate = (author: string, target: string, action: string) => boolean;
export type BlockReason = "checking" | "banned" | "timed-out" | "disconnected" | "moved" | "server-muted" | "server-deafened";
export type AimedAction = "server-mute" | "server-deafen" | "move" | "disconnect";

interface Decision {
  author: string;
  at: number;
  mute: boolean;
  deaf: boolean;
  moveTo: string;
  expiry: number;
}

export interface PolicySource {
  state(serverId: string): unknown;
  addEventListener(name: string, listener: () => void): void;
  decide(serverId: string, subject: string, permission: string, options?: { channel?: string | null; target?: string | null; joinedAt?: number | null }): { allow: boolean; reason: string };
}

export function moderatorCheck(source: PolicySource, serverId: string): MayModerate {
  return (author, target, action) => {
    const permission = (policy.MODERATION as Record<string, string | undefined>)[action];
    if (!permission || target === (source.state(serverId) as { owner: string }).owner) return false;
    return source.decide(serverId, author, permission, { target }).allow;
  };
}

export function staffOf(source: PolicySource, serverId: string): string[] {
  const [first] = policy.filters({ server: serverId, state: source.state(serverId) }) as Filter[];
  return first?.authors ?? [];
}

export function moderationFilters(serverId: string, signers: string[], targets: string[], namespaces: ReadonlyArray<(typeof MODERATION_NAMESPACES)[number]> = MODERATION_NAMESPACES): Filter[] {
  const d = targets.flatMap((target) => namespaces.map((ns) => (ns === "kick" ? "zellous-kick:" + target : "zellous-" + ns + ":" + serverId + ":" + target)));
  return [{ kinds: [MODERATION_KIND], authors: [...new Set(signers)].sort(), "#d": d.sort() }];
}

export class VoiceModeration {
  private readonly records = new Map<string, Map<string, Decision>>();
  private readonly since = new Map<string, number>();
  private readonly removals = new Map<string, { at: number; reason: "disconnected" | "moved" }>();
  serverKicked: (target: string, joinedAt: number) => boolean = () => false;
  linkedBar: (target: string) => "banned" | "timed-out" | null = () => null;

  constructor(private readonly serverId: string, private readonly mayModerate: MayModerate, private readonly now: () => number = Date.now) {}

  private store(ns: Namespace, target: string, record: Decision): boolean {
    const key = ns + "|" + target;
    const byAuthor = this.records.get(key) ?? new Map<string, Decision>();
    const previous = byAuthor.get(record.author);
    if (previous && previous.at >= record.at) return false;
    byAuthor.set(record.author, record);
    this.records.set(key, byAuthor);
    return true;
  }

  ingest(event: Pick<Event, "kind" | "pubkey" | "created_at" | "tags" | "content">): boolean {
    if (event.kind !== MODERATION_KIND) return false;
    const d = String(event.tags.find((tag) => tag[0] === "d")?.[1] ?? "");
    const scope = event.tags.find((tag) => tag[0] === "s")?.[1];
    let ns: Namespace | null = null;
    let target = "";
    for (const name of MODERATION_NAMESPACES) {
      const prefix = name === "kick" ? "zellous-kick:" : "zellous-" + name + ":" + this.serverId + ":";
      if (d.startsWith(prefix)) { ns = name; target = d.slice(prefix.length); }
    }
    if (!ns || !target) return false;
    if (scope !== this.serverId && !(scope === undefined && ns !== "kick" && event.pubkey === this.serverId.split(":")[0])) return false;
    let body: { mute?: unknown; deaf?: unknown; moveTo?: unknown; moveAt?: unknown; expiry?: unknown } = {};
    if (ns === "vmod" || ns === "timeout") {
      try { body = JSON.parse(event.content) as typeof body; } catch { return false; }
    }
    const record: Decision = { author: event.pubkey, at: event.created_at, mute: body.mute === true, deaf: body.deaf === true, moveTo: typeof body.moveTo === "string" ? body.moveTo.slice(0, 200) : "", expiry: typeof body.expiry === "number" ? body.expiry : 0 };
    const changed = this.store(ns, target, record);
    if (ns === "vmod" && record.moveTo && typeof body.moveAt === "number") this.store("move", target, { ...record, at: body.moveAt });
    return changed;
  }

  private latest(ns: Namespace, target: string): Decision | null {
    let found: Decision | null = null;
    for (const record of this.records.get(ns + "|" + target)?.values() ?? []) if ((!found || record.at > found.at) && this.mayModerate(record.author, target, ns === "move" ? "vmod" : ns)) found = record;
    return found;
  }

  forgetPresence(): void {
    this.since.clear();
    this.removals.clear();
  }

  presence(pubkey: string, action: string, at: number): void {
    if (action === "leave") { this.since.delete(pubkey); this.removals.delete(pubkey); return; }
    const since = this.since.get(pubkey);
    if (since === undefined || (action === "join" && at > since)) this.since.set(pubkey, at);
  }

  private removal(target: string, channel: string): "disconnected" | "moved" | null {
    const joinedAt = this.since.get(target);
    if (joinedAt !== undefined && this.serverKicked(target, joinedAt)) return "disconnected";
    const since = joinedAt ?? Math.floor(this.now() / 1000) - KICK_HOLD_S;
    const kick = this.latest("kick", target);
    const move = this.latest("move", target);
    if (kick && kick.at >= since) this.removals.set(target, { at: kick.at, reason: "disconnected" });
    if (move && move.moveTo !== channel && move.at >= since) this.removals.set(target, { at: move.at, reason: "moved" });
    const held = this.removals.get(target);
    if (!held) return null;
    if (held.at < since) { this.removals.delete(target); return null; }
    return held.reason;
  }

  serverBar(target: string): "banned" | "timed-out" | null {
    const ban = this.latest("ban", target);
    if (ban && ban.at >= (this.latest("unban", target)?.at ?? 0)) return "banned";
    const timeout = this.latest("timeout", target);
    return timeout && timeout.expiry > Math.floor(this.now() / 1000) ? "timed-out" : null;
  }

  private barred(target: string, channel: string): BlockReason | null {
    return this.serverBar(target) ?? this.removal(target, channel);
  }

  outboundBar(target: string): "banned" | "timed-out" | null {
    return this.serverBar(target) ?? this.linkedBar(target);
  }

  speakerBlock(target: string, channel: string): BlockReason | null {
    return this.linkedBar(target) ?? this.barred(target, channel) ?? (this.latest("vmod", target)?.mute ? "server-muted" : null);
  }

  listenerBlock(target: string, channel: string): BlockReason | null {
    return this.barred(target, channel) ?? (this.latest("vmod", target)?.deaf ? "server-deafened" : null);
  }

  removedFrom(target: string, channel: string): BlockReason | null {
    return this.barred(target, channel);
  }

  aimedAt(target: string): AimedAction[] {
    const out: AimedAction[] = [];
    const vmod = this.latest("vmod", target);
    if (vmod?.mute) out.push("server-mute");
    if (vmod?.deaf) out.push("server-deafen");
    if (this.latest("move", target)) out.push("move");
    if (this.latest("kick", target)) out.push("disconnect");
    return out;
  }
}
