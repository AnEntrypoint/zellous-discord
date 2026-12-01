export interface Guest {
  id: string;
  name: string;
  avatar: string;
  selfMute: boolean;
  selfDeaf: boolean;
  since: number;
}

export interface GuestPublisher {
  roster(roomId: string, guests: Guest[]): void;
  edge(roomId: string, userId: string, speaking: boolean): void;
}

export interface GuestInfo {
  id: string;
  name: string;
  avatar: string;
  selfMute: boolean;
  selfDeaf: boolean;
}

export interface GuestOptions {
  minEdgeGapMs: number;
  repeatMs: number;
  rosterDebounceMs: number;
  rosterRefreshMs: number;
  now: () => number;
}

export const GUEST_DEFAULTS: GuestOptions = { minEdgeGapMs: 220, repeatMs: 3000, rosterDebounceMs: 400, rosterRefreshMs: 120000, now: Date.now };

interface Member {
  info: GuestInfo;
  since: number;
  channelId: string;
  speaking: boolean;
  wanted: boolean;
  lastEdgeAt: number;
  lastSentSpeaking: boolean;
}

export class GuestPresence {
  private readonly members = new Map<string, Member>();
  private readonly rosterSent = new Map<string, string>();
  private rosterTimer: NodeJS.Timeout | null = null;
  private rosterDirty = new Set<string>();
  private ticker: NodeJS.Timeout | null = null;
  edgesSent = 0;
  edgesCoalesced = 0;
  rostersSent = 0;
  reconcileJoined = 0;
  reconcileLeft = 0;
  reconcileChanged = 0;

  private ticks = 0;

  constructor(private readonly roomFor: (channelId: string) => string | null, private readonly publisher: GuestPublisher, private readonly options: GuestOptions = GUEST_DEFAULTS, private readonly roomIds: () => string[] = () => []) {}

  start(): void {
    this.ensureRooms();
    this.ticker = setInterval(() => this.tick(), 50);
    this.ticker.unref();
  }

  ensureRooms(): void {
    for (const roomId of this.roomIds()) if (!this.rosterSent.has(roomId) && !this.rosterDirty.has(roomId)) this.markRoster(roomId);
  }

  republishAll(): void {
    for (const roomId of new Set([...this.roomIds(), ...this.rosterSent.keys()])) this.markRoster(roomId);
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    if (this.rosterTimer) clearTimeout(this.rosterTimer);
    this.ticker = null;
    this.rosterTimer = null;
  }

  join(channelId: string, info: GuestInfo): void {
    const roomId = this.roomFor(channelId);
    const existing = this.members.get(info.id);
    if (existing && existing.channelId !== channelId) this.leave(info.id);
    const current = this.members.get(info.id);
    if (current) {
      const changed = current.info.name !== info.name || current.info.avatar !== info.avatar || current.info.selfMute !== info.selfMute || current.info.selfDeaf !== info.selfDeaf;
      current.info = info;
      if ((info.selfMute || info.selfDeaf) && current.speaking) this.setSpeaking(info.id, false);
      if (changed && roomId) this.markRoster(roomId);
      return;
    }
    this.members.set(info.id, { info, since: this.options.now(), channelId, speaking: false, wanted: false, lastEdgeAt: 0, lastSentSpeaking: false });
    if (roomId) this.markRoster(roomId);
  }

  leave(userId: string): void {
    const member = this.members.get(userId);
    if (!member) return;
    const roomId = this.roomFor(member.channelId);
    if (roomId && member.lastSentSpeaking) { this.publisher.edge(roomId, userId, false); this.edgesSent += 1; }
    this.members.delete(userId);
    if (roomId) this.markRoster(roomId);
  }

  setSpeaking(userId: string, speaking: boolean): void {
    const member = this.members.get(userId);
    if (!member) return;
    if (speaking && (member.info.selfMute || member.info.selfDeaf)) speaking = false;
    member.wanted = speaking;
    member.speaking = speaking;
    this.flush(userId, member, this.options.now());
  }

  private flush(userId: string, member: Member, now: number): void {
    const roomId = this.roomFor(member.channelId);
    if (!roomId) return;
    const repeat = member.wanted && member.lastSentSpeaking && now - member.lastEdgeAt >= this.options.repeatMs;
    if (member.wanted === member.lastSentSpeaking && !repeat) return;
    if (now - member.lastEdgeAt < this.options.minEdgeGapMs) { this.edgesCoalesced += 1; return; }
    this.publisher.edge(roomId, userId, member.wanted);
    this.edgesSent += 1;
    member.lastSentSpeaking = member.wanted;
    member.lastEdgeAt = now;
  }

  tick(): void {
    const now = this.options.now();
    for (const [userId, member] of this.members) this.flush(userId, member, now);
    this.ticks += 1;
    if (this.ticks % 100 === 0) this.ensureRooms();
  }

  private markRoster(roomId: string): void {
    this.rosterDirty.add(roomId);
    if (this.rosterTimer) return;
    this.rosterTimer = setTimeout(() => { this.rosterTimer = null; this.publishDirty(); }, this.options.rosterDebounceMs);
    this.rosterTimer.unref();
  }

  guestsIn(roomId: string): Guest[] {
    return [...this.members.values()].filter((member) => this.roomFor(member.channelId) === roomId).sort((a, b) => a.since - b.since || (a.info.id < b.info.id ? -1 : 1)).map((member) => ({ id: member.info.id, name: member.info.name, avatar: member.info.avatar, selfMute: member.info.selfMute, selfDeaf: member.info.selfDeaf, since: member.since }));
  }

  publishDirty(): void {
    const rooms = new Set(this.rosterDirty);
    this.rosterDirty.clear();
    for (const roomId of rooms) {
      const guests = this.guestsIn(roomId);
      const key = JSON.stringify(guests);
      this.rosterSent.set(roomId, key);
      this.publisher.roster(roomId, guests);
      this.rostersSent += 1;
    }
  }

  refreshRosters(): void {
    for (const roomId of this.rosterSent.keys()) this.markRoster(roomId);
  }

  reconcile(present: Array<{ channelId: string; info: GuestInfo }>): { joined: number; left: number; changed: number } {
    let joined = 0;
    let left = 0;
    let changed = 0;
    const wanted = new Set<string>();
    for (const item of present) {
      wanted.add(item.info.id);
      const existing = this.members.get(item.info.id);
      if (!existing) joined += 1;
      else if (existing.channelId !== item.channelId || existing.info.selfMute !== item.info.selfMute || existing.info.selfDeaf !== item.info.selfDeaf || existing.info.name !== item.info.name || existing.info.avatar !== item.info.avatar) changed += 1;
      else continue;
      this.join(item.channelId, item.info);
    }
    for (const userId of [...this.members.keys()]) if (!wanted.has(userId)) { this.leave(userId); left += 1; }
    this.reconcileJoined += joined;
    this.reconcileLeft += left;
    this.reconcileChanged += changed;
    return { joined, left, changed };
  }

  count(): number {
    return this.members.size;
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "guests.present", value: this.members.size, kind: "gauge" },
      { name: "guests.edges_sent", value: this.edgesSent, kind: "counter" },
      { name: "guests.edges_coalesced", value: this.edgesCoalesced, kind: "counter" },
      { name: "guests.rosters_sent", value: this.rostersSent, kind: "counter" },
      { name: "guests.reconcile_joined", value: this.reconcileJoined, kind: "counter" },
      { name: "guests.reconcile_left", value: this.reconcileLeft, kind: "counter" },
      { name: "guests.reconcile_changed", value: this.reconcileChanged, kind: "counter" }
    ];
  }
}
