import { verifyEvent, type Event } from "nostr-tools/pure";

export const KIND_APP_DATA = 30078;
export const MAX_FUTURE_SECONDS = 300;
const HEX64 = /^[0-9a-f]{64}$/;
const CLIP_ID = /^[A-Za-z0-9_-]{1,40}$/;

export interface RadioConfig {
  on: boolean;
  url: string;
  name: string;
  volume: number;
}

export type RadioVerdict = { ok: true; roomId: string; signer: string; createdAt: number; config: RadioConfig } | { ok: false; reason: string };

export interface RolesState {
  admins: string[];
  mods: string[];
  editors: string[];
}

export function verifiedSignature(event: Event): boolean {
  try { return verifyEvent({ id: event.id, pubkey: event.pubkey, created_at: event.created_at, kind: event.kind, tags: event.tags, content: event.content, sig: event.sig }); } catch { return false; }
}

export function creatorOf(serverId: string): string {
  return serverId.split(":")[0]?.toLowerCase() ?? "";
}

export function dTagOf(event: Pick<Event, "tags">): string | null {
  const tag = (event.tags ?? []).find((item) => item[0] === "d");
  return typeof tag?.[1] === "string" ? tag[1] : null;
}

export function tagValue(event: Pick<Event, "tags">, name: string): string | null {
  const tag = (event.tags ?? []).find((item) => item[0] === name);
  return typeof tag?.[1] === "string" ? tag[1] : null;
}

export class RolesView {
  private state: RolesState = { admins: [], mods: [], editors: [] };
  private stamp = 0;
  private readonly creator: string;

  constructor(private readonly serverId: string) {
    this.creator = creatorOf(serverId);
  }

  apply(event: Event): boolean {
    if (event.kind !== KIND_APP_DATA || dTagOf(event) !== "zellous-roles:" + this.serverId) return false;
    if (event.created_at < this.stamp) return false;
    let data: { admins?: unknown; mods?: unknown };
    try { data = JSON.parse(event.content) as typeof data; } catch { return false; }
    const admins = stringList(data.admins);
    const signedByOwner = event.pubkey === this.creator;
    const signedByAdmin = this.state.admins.includes(event.pubkey) && sameSet(admins, this.state.admins);
    if (!signedByOwner && !signedByAdmin) return false;
    if (!verifiedSignature(event)) return false;
    this.stamp = event.created_at;
    this.state = { admins, mods: stringList(data.mods), editors: stringList((data as { editors?: unknown }).editors) };
    return true;
  }

  isOwner(pubkey: string): boolean {
    return pubkey === this.creator;
  }

  isAdmin(pubkey: string): boolean {
    return this.isOwner(pubkey) || this.state.admins.includes(pubkey);
  }

  isMod(pubkey: string): boolean {
    return this.isAdmin(pubkey) || this.state.mods.includes(pubkey);
  }

  rank(pubkey: string): number {
    if (this.isOwner(pubkey)) return 4;
    if (this.state.admins.includes(pubkey)) return 3;
    if (this.state.mods.includes(pubkey)) return 2;
    if (this.state.editors.includes(pubkey)) return 1;
    return 0;
  }

  snapshot(): RolesState {
    return { admins: [...this.state.admins], mods: [...this.state.mods], editors: [...this.state.editors] };
  }
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && HEX64.test(item)) : [];
}

function sameSet(a: string[], b: string[]): boolean {
  return a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
}

export function parseRadioContent(raw: string): RadioConfig | null {
  let data: { v?: unknown; on?: unknown; url?: unknown; name?: unknown; volume?: unknown };
  try { data = JSON.parse(raw) as typeof data; } catch { return null; }
  if (data.v !== 1 || typeof data.on !== "boolean" || typeof data.url !== "string" || typeof data.volume !== "number") return null;
  if (!Number.isFinite(data.volume) || data.volume < 0 || data.volume > 1) return null;
  const name = typeof data.name === "string" ? data.name.slice(0, 32) : "";
  const url = data.url.trim();
  if (url !== "" && !(url.length <= 2048 && /^https?:\/\/[^\s]+$/i.test(url))) return null;
  return { on: data.on, url, name, volume: data.volume };
}

export function checkRadioEvent(event: Event, serverId: string, rooms: ReadonlyMap<string, string>, roles: RolesView, nowSeconds: number): RadioVerdict {
  if (event.kind !== KIND_APP_DATA) return { ok: false, reason: "KIND" };
  const d = dTagOf(event);
  if (!d || !d.startsWith("zellous-radio:")) return { ok: false, reason: "D_TAG" };
  const roomId = d.slice("zellous-radio:".length);
  if (!rooms.has(roomId)) return { ok: false, reason: "UNKNOWN_ROOM" };
  if (tagValue(event, "s") !== serverId) return { ok: false, reason: "SERVER_TAG" };
  if (event.created_at > nowSeconds + MAX_FUTURE_SECONDS) return { ok: false, reason: "FUTURE" };
  if (!verifiedSignature(event)) return { ok: false, reason: "SIGNATURE" };
  if (!roles.isAdmin(event.pubkey)) return { ok: false, reason: "NOT_ADMIN" };
  const config = parseRadioContent(event.content);
  if (!config) return { ok: false, reason: "CONTENT" };
  return { ok: true, roomId, signer: event.pubkey, createdAt: event.created_at, config };
}

export interface Clip {
  id: string;
  name: string;
  url: string;
  sha256: string;
  bytes: number;
  durMs: number;
  volume: number;
  order: number;
  allow: "all" | "mods" | "admins" | string[];
}

export interface BoardClip extends Clip {
  author: string;
}

export function clipUrlAllowed(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
}

export function parseClips(raw: string): Clip[] | null {
  let data: { v?: unknown; clips?: unknown };
  try { data = JSON.parse(raw) as typeof data; } catch { return null; }
  if (data.v !== 1 || !Array.isArray(data.clips)) return null;
  const out: Clip[] = [];
  for (const item of data.clips.slice(0, 24) as Array<Record<string, unknown>>) {
    const listed = Array.isArray(item.allow) ? stringList(item.allow) : null;
    const allow = item.allow === "all" || item.allow === "mods" || item.allow === "admins" ? item.allow : listed === null ? null : listed.length === 0 ? "admins" : listed;
    if (typeof item.id !== "string" || !CLIP_ID.test(item.id) || typeof item.name !== "string" || item.name.length > 32 || typeof item.url !== "string" || !clipUrlAllowed(item.url) || typeof item.sha256 !== "string" || !HEX64.test(item.sha256)) continue;
    if (typeof item.bytes !== "number" || item.bytes < 1 || item.bytes > 1048576 || typeof item.durMs !== "number" || item.durMs < 1 || item.durMs > 15000 || typeof item.order !== "number" || allow === null) continue;
    const volume = item.volume === undefined ? 1 : item.volume;
    if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0.05 || volume > 1) continue;
    if (out.some((existing) => existing.id === item.id)) continue;
    out.push({ id: item.id, name: item.name.replace(/[\u0000-\u001f\u007f]/g, ""), url: item.url, sha256: item.sha256, bytes: item.bytes, durMs: item.durMs, volume, order: item.order, allow });
  }
  return out;
}

export function parseMuted(raw: string): string[] | null {
  let data: { v?: unknown; muted?: unknown };
  try { data = JSON.parse(raw) as typeof data; } catch { return null; }
  if (data.v !== 1 || !Array.isArray(data.muted)) return null;
  return data.muted.filter((item): item is string => typeof item === "string" && HEX64.test(item)).slice(0, 200);
}

export function parseHidden(raw: string): string[] | null {
  let data: { v?: unknown; hidden?: unknown };
  try { data = JSON.parse(raw) as typeof data; } catch { return null; }
  if (data.v !== 1 || !Array.isArray(data.hidden)) return null;
  return data.hidden.filter((item): item is string => typeof item === "string" && /^[0-9a-f]{64}:[A-Za-z0-9_-]{1,40}$/.test(item)).slice(0, 200);
}

export type PlayerKind = { kind: "zellous"; pubkey: string } | { kind: "discord"; userId: string };

export function canPlayClip(clip: Pick<BoardClip, "allow" | "author">, player: PlayerKind, roles: RolesView): boolean {
  if (player.kind === "discord") return clip.allow === "all";
  if (player.pubkey === clip.author) return true;
  if (clip.allow === "all") return true;
  if (clip.allow === "mods") return roles.isMod(player.pubkey);
  if (clip.allow === "admins") return roles.isAdmin(player.pubkey);
  return clip.allow.includes(player.pubkey) || roles.isAdmin(player.pubkey);
}
