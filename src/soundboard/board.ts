import type { Event, Filter } from "nostr-tools";
import { canPlayClip, dTagOf, KIND_APP_DATA, parseClips, parseHidden, parseMuted, verifiedSignature, type BoardClip, type PlayerKind, type RolesView } from "../radio/schema.js";

export interface BoardPool {
  subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): unknown;
}

export class SoundboardBoard {
  private readonly boards = new Map<string, { at: number; id: string; clips: BoardClip[] }>();
  private readonly hides = new Map<string, Event>();
  private readonly mutes = new Map<string, Event>();

  constructor(private readonly pool: BoardPool, private readonly serverId: string, private readonly roles: RolesView) {}

  start(): void {
    this.pool.subscribe("zdb-soundboard-" + this.serverId, [{ kinds: [KIND_APP_DATA], "#d": ["zellous-soundboard:" + this.serverId, "zellous-soundboard-hide:" + this.serverId, "zellous-soundboard-mute:" + this.serverId] }], (event) => this.observe(event));
  }

  observe(event: Event): boolean {
    if (event.kind !== KIND_APP_DATA) return false;
    const d = dTagOf(event);
    if (d === "zellous-soundboard:" + this.serverId) {
      const previous = this.boards.get(event.pubkey);
      if (previous && (previous.at > event.created_at || (previous.at === event.created_at && previous.id <= event.id))) return false;
      if (!verifiedSignature(event)) return false;
      const clips = parseClips(event.content);
      if (!clips) return false;
      this.boards.set(event.pubkey, { at: event.created_at, id: event.id, clips: clips.map((clip) => ({ ...clip, author: event.pubkey })) });
      return true;
    }
    if (d === "zellous-soundboard-hide:" + this.serverId) {
      const previous = this.hides.get(event.pubkey);
      if (previous && (previous.created_at > event.created_at || (previous.created_at === event.created_at && previous.id <= event.id))) return false;
      if (!verifiedSignature(event)) return false;
      this.hides.set(event.pubkey, event);
      return true;
    }
    if (d === "zellous-soundboard-mute:" + this.serverId) {
      const previous = this.mutes.get(event.pubkey);
      if (previous && (previous.created_at > event.created_at || (previous.created_at === event.created_at && previous.id <= event.id))) return false;
      if (!verifiedSignature(event)) return false;
      this.mutes.set(event.pubkey, event);
      return true;
    }
    return false;
  }

  muted(): Set<string> {
    const out = new Set<string>();
    for (const event of this.mutes.values()) {
      const signerRank = this.roles.rank(event.pubkey);
      if (signerRank < 2) continue;
      for (const target of parseMuted(event.content) ?? []) if (this.roles.rank(target) < signerRank) out.add(target);
    }
    return out;
  }

  isMuted(pubkey: string): boolean {
    return this.muted().has(pubkey);
  }

  hidden(): Set<string> {
    const out = new Set<string>();
    for (const event of this.hides.values()) {
      if (!this.roles.isAdmin(event.pubkey)) continue;
      for (const key of parseHidden(event.content) ?? []) out.add(key);
    }
    return out;
  }

  clips(): BoardClip[] {
    const hidden = this.hidden();
    const out: BoardClip[] = [];
    for (const author of [...this.boards.keys()].sort()) {
      const entry = this.boards.get(author)!;
      for (const clip of [...entry.clips].sort((a, b) => a.order - b.order)) if (!hidden.has(author + ":" + clip.id)) out.push(clip);
    }
    return out;
  }

  lookup(author: string, id: string): BoardClip | null {
    return this.boards.get(author)?.clips.find((clip) => clip.id === id) ?? null;
  }

  playable(player: PlayerKind): BoardClip[] {
    return this.clips().filter((clip) => canPlayClip(clip, player, this.roles));
  }

  find(query: string): { clip: BoardClip | null; ambiguous: BoardClip[] } {
    const clips = this.clips();
    const wanted = query.trim();
    const colon = wanted.indexOf(":");
    if (colon > 0) {
      const author = wanted.slice(0, colon).toLowerCase();
      const id = wanted.slice(colon + 1);
      const exact = clips.filter((clip) => clip.author.startsWith(author) && clip.id === id);
      if (exact.length === 1) return { clip: exact[0], ambiguous: [] };
    }
    const byId = clips.filter((clip) => clip.id === wanted);
    if (byId.length === 1) return { clip: byId[0], ambiguous: [] };
    const lower = wanted.toLowerCase();
    const byName = clips.filter((clip) => clip.name.toLowerCase() === lower || clip.id.toLowerCase() === lower);
    if (byName.length === 1) return { clip: byName[0], ambiguous: [] };
    return { clip: null, ambiguous: byName.length > 1 ? byName : byId };
  }
}
