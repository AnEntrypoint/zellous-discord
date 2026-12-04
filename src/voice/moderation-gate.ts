import type { Event, Filter } from "nostr-tools";
import { MODERATION_WAIT_MS, moderationFilters, VoiceModeration, type AimedAction, type BlockReason, type MayModerate } from "./moderation.js";
import type { MetricSample } from "../observability.js";

const PRESENCE_FRESH_MS = 45000;

export interface ModerationPool {
  subscribe(subId: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url: string) => void): unknown;
  unsubscribe(subId: string): unknown;
  eoseFromAll(done: () => void, timeoutMs: number): (url: string) => void;
}

interface GatedSender {
  sendRtp(packet: unknown): Promise<unknown>;
}

interface GatedPeer {
  pc?: { getTransceivers?(): unknown[] } | null;
  relays?: Map<string, { tx: unknown }>;
}

export interface ModeratedVoice {
  sfu?: { hub?: string | null };
  peers?: Map<string, GatedPeer>;
  relayed?: Map<string, unknown>;
  _closePeer?(pubkey: string): unknown;
  _dropRelayed?(pubkey: string): unknown;
}

export interface GuestAlias {
  id: string;
  targets: string[];
}

export interface ModerationOptions {
  serverId: string;
  self: string;
  pool: ModerationPool;
  mayModerate: MayModerate;
  staff: () => string[];
  serverKicked?: (pubkey: string, joinedAt: number) => boolean;
  linkedBar?: (pubkey: string) => "banned" | "timed-out" | null;
  report: (pubkey: string, speaker: BlockReason | null, listener: BlockReason | null) => void;
  now?: () => number;
}

export interface ModerationView {
  blockedSpeakers: Array<{ pubkey: string; reason: BlockReason }>;
  deafListeners: Array<{ pubkey: string; reason: BlockReason }>;
  aimedAtGuests: Array<{ guest: string; target: string; actions: AimedAction[] }>;
  suppressedFromZellous: number;
  suppressedToZellous: number;
}

export class ModerationGate {
  readonly rules: VoiceModeration;
  private readonly targets = new Set<string>();
  private readonly pending = new Map<string, number>();
  private readonly rulesBySender = new WeakMap<object, { target: string; source: string; carries: boolean }>();
  private readonly seen = new Map<string, string>();
  private guests: GuestAlias[] = [];
  private subscribed = "";
  private signers = "";
  private channel = "";
  suppressedFromZellous = 0;
  suppressedToZellous = 0;
  private readonly subId: string;
  private readonly now: () => number;

  constructor(private readonly options: ModerationOptions) {
    this.now = options.now ?? Date.now;
    this.rules = new VoiceModeration(options.serverId, options.mayModerate, this.now);
    if (options.serverKicked) this.rules.serverKicked = options.serverKicked;
    if (options.linkedBar) this.rules.linkedBar = options.linkedBar;
    this.subId = "zdb-voice-moderation-" + options.serverId;
  }

  enter(channel: string): void {
    this.channel = channel;
    this.rules.presence(this.options.self, "join", Math.floor(this.now() / 1000));
    this.watch([this.options.self]);
  }

  exit(): void {
    this.channel = "";
    this.guests = [];
    this.seen.clear();
    this.targets.clear();
    this.pending.clear();
    this.rules.forgetPresence();
    this.close();
  }

  watch(pubkeys: string[]): void {
    let added = false;
    for (const pubkey of pubkeys) {
      if (this.targets.has(pubkey)) continue;
      this.targets.add(pubkey);
      this.pending.set(pubkey, this.now() + MODERATION_WAIT_MS);
      added = true;
    }
    if (added) this.refresh();
  }

  setGuests(guests: GuestAlias[]): void {
    this.guests = guests;
    this.watch(guests.flatMap((guest) => guest.targets));
  }

  refresh(): void {
    if (this.targets.size === 0) return;
    const signers = [this.options.serverId.split(":")[0], ...this.options.staff()];
    if (this.signers !== signers.join()) {
      if (this.signers) for (const pubkey of this.targets) this.pending.set(pubkey, this.now() + MODERATION_WAIT_MS);
      this.signers = signers.join();
    }
    const filters = moderationFilters(this.options.serverId, signers, [...this.targets]);
    const key = JSON.stringify(filters);
    if (key === this.subscribed) return;
    this.subscribed = key;
    const asked = [...this.pending.keys()];
    this.options.pool.subscribe(this.subId, filters, (event) => { this.rules.ingest(event); }, this.options.pool.eoseFromAll(() => { for (const pubkey of asked) this.pending.delete(pubkey); }, MODERATION_WAIT_MS));
  }

  close(): void {
    if (this.subscribed) this.options.pool.unsubscribe(this.subId);
    this.subscribed = "";
    this.signers = "";
  }

  presence(event: { pubkey: string; created_at: number; content: string }): void {
    if (event.pubkey === this.options.self) return;
    let data: { action?: unknown; ts?: unknown };
    try { data = JSON.parse(event.content) as typeof data; } catch { return; }
    if (typeof data.ts !== "number" || this.now() - data.ts > PRESENCE_FRESH_MS) return;
    this.watch([event.pubkey]);
    this.rules.presence(event.pubkey, String(data.action ?? ""), event.created_at);
  }

  private checking(pubkey: string): boolean {
    const until = this.pending.get(pubkey);
    if (until === undefined) return false;
    if (this.now() < until) return true;
    this.pending.delete(pubkey);
    return false;
  }

  speakerBlock(pubkey: string): BlockReason | null {
    this.watch([pubkey]);
    return this.checking(pubkey) ? "checking" : this.rules.speakerBlock(pubkey, this.channel);
  }

  listenerBlock(pubkey: string): BlockReason | null {
    this.watch([pubkey]);
    return this.checking(pubkey) ? "checking" : this.rules.listenerBlock(pubkey, this.channel);
  }

  selfMuted(): boolean {
    return this.rules.speakerBlock(this.options.self, this.channel) === "server-muted";
  }

  selfDeafened(): boolean {
    return this.rules.listenerBlock(this.options.self, this.channel) === "server-deafened";
  }

  selfRemoved(): BlockReason | null {
    return this.channel ? this.rules.removedFrom(this.options.self, this.channel) : null;
  }

  gateSenders(voice: ModeratedVoice): void {
    for (const [target, peer] of voice.peers ?? []) {
      const carries = voice.sfu?.hub === target && target !== this.options.self;
      for (const item of peer.pc?.getTransceivers?.() ?? []) {
        const transceiver = item as { kind?: string; sender?: GatedSender };
        const sender = transceiver.sender;
        if (!sender || transceiver.kind !== "audio") continue;
        let source = this.options.self;
        for (const [feed, relay] of peer.relays ?? []) if (relay.tx === item) source = feed;
        const rule = this.rulesBySender.get(sender);
        if (rule) { rule.target = target; rule.source = source; rule.carries = carries; continue; }
        const created = { target, source, carries };
        this.rulesBySender.set(sender, created);
        const send = sender.sendRtp.bind(sender);
        sender.sendRtp = (packet: unknown) => {
          const silent = (!created.carries && this.listenerBlock(created.target) !== null) || (created.source === this.options.self ? this.selfMuted() : this.speakerBlock(created.source) !== null);
          if (!silent) return send(packet);
          this.suppressedToZellous += 1;
          return Promise.resolve();
        };
      }
    }
  }

  tick(voice: ModeratedVoice): void {
    const present = [...(voice.peers?.keys() ?? []), ...(voice.relayed?.keys() ?? [])];
    this.watch(present);
    this.gateSenders(voice);
    for (const pubkey of present) {
      if (this.checking(pubkey)) continue;
      const speaker = this.rules.speakerBlock(pubkey, this.channel);
      const listener = this.rules.listenerBlock(pubkey, this.channel);
      const key = String(speaker) + "/" + String(listener);
      const before = this.seen.get(pubkey) ?? "null/null";
      if (key === before) continue;
      this.seen.set(pubkey, key);
      this.options.report(pubkey, speaker, listener);
      if (this.rules.removedFrom(pubkey, this.channel)) { voice._closePeer?.(pubkey); voice._dropRelayed?.(pubkey); }
    }
  }

  view(): ModerationView {
    const blockedSpeakers: ModerationView["blockedSpeakers"] = [];
    const deafListeners: ModerationView["deafListeners"] = [];
    for (const pubkey of this.channel ? this.targets : []) {
      const speaker = this.rules.speakerBlock(pubkey, this.channel);
      const listener = this.rules.listenerBlock(pubkey, this.channel);
      if (speaker) blockedSpeakers.push({ pubkey, reason: speaker });
      if (listener) deafListeners.push({ pubkey, reason: listener });
    }
    const aimedAtGuests = this.guests.flatMap((guest) => guest.targets.map((target) => ({ guest: guest.id, target, actions: this.rules.aimedAt(target) }))).filter((item) => item.actions.length > 0);
    const guestTargets = new Set(this.guests.flatMap((guest) => guest.targets));
    return { blockedSpeakers: blockedSpeakers.filter((item) => !guestTargets.has(item.pubkey)), deafListeners: deafListeners.filter((item) => !guestTargets.has(item.pubkey)), aimedAtGuests, suppressedFromZellous: this.suppressedFromZellous, suppressedToZellous: this.suppressedToZellous };
  }

  samples(): MetricSample[] {
    const view = this.view();
    return [
      { name: "voice.moderation.blocked_speakers", value: view.blockedSpeakers.length, kind: "gauge" },
      { name: "voice.moderation.deaf_listeners", value: view.deafListeners.length, kind: "gauge" },
      { name: "voice.moderation.aimed_at_guests", value: view.aimedAtGuests.length, kind: "gauge" },
      { name: "voice.moderation.suppressed_from_zellous", value: view.suppressedFromZellous, kind: "counter" },
      { name: "voice.moderation.suppressed_to_zellous", value: view.suppressedToZellous, kind: "counter" }
    ];
  }
}
