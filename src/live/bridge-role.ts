import { verifyEvent, type Event, type Filter } from "nostr-tools";
import { npubEncode } from "nostr-tools/nip19";
import { getPublicKey } from "nostr-tools/pure";
import { policy, type PolicyStateLike, type PolicyStoreLike } from "wireweave";

export const BRIDGE_ROLE = "bridge";
export const MEMBER_PREFIX = "zellous-member:";
const SUBSCRIPTION = "zdb-bridge-role";
const HOLDER = "zdb-bridge-role";
const MAX_CLAIMANTS = 20;

export type RoleStanding = "assigned" | "not-assigned" | "refused";
export type SignerKind = "role" | "owner" | "none";

export interface Standing {
  standing: RoleStanding;
  reason: string;
}

export interface KeyReport extends Standing {
  publicKey: string;
  npub: string;
}

export interface RoleReport {
  statePublishing: KeyReport;
  voice: KeyReport & { refusedRooms: Array<{ name: string; permission: string; reason: string }>; screening: VoiceScreening };
  signingWith: SignerKind;
  signerPublicKey: string | null;
  changedAt: string | null;
  switches: number;
  policyEvents: number;
}

export type VoiceScreening = "off" | "admitted" | "voice-key-not-admitted";

export function screeningOf(state: PolicyStateLike, pubkey: string): VoiceScreening {
  if (!state.rules.screening) return "off";
  return state.admitted.has(pubkey) ? "admitted" : "voice-key-not-admitted";
}

interface Claim {
  author: string;
  at: number;
  roles: string[];
}

export function rolesClaimed(content: string): string[] {
  try {
    const roles = (JSON.parse(content) as { roles?: unknown }).roles;
    return Array.isArray(roles) ? roles.filter((role): role is string => typeof role === "string") : [];
  } catch {
    return [];
  }
}

export function standingOf(state: PolicyStateLike, pubkey: string, claims: Claim[]): Standing {
  if (state.banned.has(pubkey)) return { standing: "refused", reason: "this key is banned on the server" };
  const held = state.members.get(pubkey) ?? [];
  if (held.includes(BRIDGE_ROLE) && policy.mayPublishBridgeState(state, pubkey)) return { standing: "assigned", reason: "the owner gave this key the Bridge role" };
  const newest = [...claims].sort((a, b) => b.at - a.at);
  const byOwner = newest.find((claim) => claim.author === state.owner);
  const byOther = newest.find((claim) => claim.author !== state.owner && claim.roles.includes(BRIDGE_ROLE));
  if (byOther && (!byOwner || byOther.at > byOwner.at)) return { standing: "refused", reason: "the Bridge role was given by " + byOther.author.slice(0, 8) + ", not the owner; only the owner can give it" };
  if (byOwner?.roles.includes(BRIDGE_ROLE)) return { standing: "refused", reason: "the owner assigned the Bridge role but the policy engine does not accept it" };
  if (held.length) return { standing: "not-assigned", reason: "this key holds " + held.join(",") + " but not the Bridge role" };
  if (byOwner) return { standing: "not-assigned", reason: "the owner removed the Bridge role from this key" };
  return { standing: "not-assigned", reason: "waiting for the owner to assign the Bridge role" };
}

export interface BridgeRolePorts {
  serverId: string;
  stateKey: Uint8Array;
  ownerKey: Uint8Array | null;
  voicePubkey: string;
  store: PolicyStoreLike;
  pool: {
    subscribe(id: string, filters: Filter[], onEvent: (event: Event) => void): unknown;
    unsubscribe(id: string): unknown;
  };
  voiceRooms: () => Array<{ name: string; channelId: string }>;
  log: (level: "info" | "warn", message: string, detail: Record<string, unknown>) => void;
  now?: () => number;
}

export class BridgeRole {
  private readonly statePubkey: string;
  private readonly claims = new Map<string, Map<string, Claim>>();
  private readonly listeners: Array<(key: Uint8Array | null, kind: SignerKind) => void> = [];
  private readonly review = (): void => { this.evaluate(); };
  private kind: SignerKind;
  private seen = "";
  private changedAt: string | null = null;
  private switches = 0;

  constructor(private readonly ports: BridgeRolePorts) {
    this.statePubkey = getPublicKey(ports.stateKey);
    this.kind = ports.ownerKey ? "owner" : "none";
  }

  start(): void {
    this.ports.store.addEventListener("updated", this.review);
    this.ports.store.subscribe(this.ports.serverId, HOLDER);
    this.ports.pool.subscribe(SUBSCRIPTION, [{ kinds: [policy.POLICY_KIND], "#d": [this.dtag(this.statePubkey), this.dtag(this.ports.voicePubkey)] }], (event) => { this.ingest(event); });
    this.evaluate();
  }

  close(): void {
    this.ports.store.removeEventListener("updated", this.review);
    this.ports.store.unsubscribe(this.ports.serverId, HOLDER);
    this.ports.pool.unsubscribe(SUBSCRIPTION);
    this.listeners.length = 0;
  }

  onSigner(listener: (key: Uint8Array | null, kind: SignerKind) => void): void {
    this.listeners.push(listener);
  }

  signingWith(): SignerKind {
    return this.kind;
  }

  signingKey(): Uint8Array | null {
    return this.kind === "role" ? this.ports.stateKey : this.kind === "owner" ? this.ports.ownerKey : null;
  }

  ingest(event: Event): void {
    if (event.kind !== policy.POLICY_KIND || !verifyEvent(event)) return;
    const d = event.tags.find((tag) => tag[0] === "d")?.[1];
    const pubkey = [this.statePubkey, this.ports.voicePubkey].find((key) => d === this.dtag(key));
    if (!pubkey) return;
    const byAuthor = this.claims.get(pubkey) ?? new Map<string, Claim>();
    this.claims.set(pubkey, byAuthor);
    const previous = byAuthor.get(event.pubkey);
    if (previous && previous.at >= event.created_at) return;
    const owner = this.ports.serverId.split(":")[0];
    if (!previous && event.pubkey !== owner && byAuthor.size >= MAX_CLAIMANTS) return;
    byAuthor.set(event.pubkey, { author: event.pubkey, at: event.created_at, roles: rolesClaimed(event.content) });
    if (event.pubkey === owner) this.ports.store.ingest(this.ports.serverId, event);
    this.evaluate();
  }

  evaluate(): void {
    const state = this.ports.store.state(this.ports.serverId);
    const publishing = this.standing(state, this.statePubkey);
    const voice = this.standing(state, this.ports.voicePubkey);
    const next: SignerKind = publishing.standing === "assigned" ? "role" : this.ports.ownerKey ? "owner" : "none";
    const summary = publishing.standing + "|" + publishing.reason + "|" + voice.standing + "|" + voice.reason;
    if (summary !== this.seen) {
      this.seen = summary;
      const refused = publishing.standing === "refused" || voice.standing === "refused";
      this.ports.log(refused ? "warn" : "info", refused ? "bridge role refused" : "bridge role standing", { statePublishing: publishing, voice, signingWith: next });
    }
    if (next === this.kind) return;
    this.kind = next;
    this.switches += 1;
    this.changedAt = new Date(this.ports.now?.() ?? Date.now()).toISOString();
    this.ports.log(next === "none" ? "warn" : "info", "bridge state signer changed", { signingWith: next });
    for (const listener of this.listeners) listener(this.signingKey(), next);
  }

  report(): RoleReport {
    const state = this.ports.store.state(this.ports.serverId);
    const key = this.signingKey();
    const refusedRooms: RoleReport["voice"]["refusedRooms"] = [];
    for (const room of this.ports.voiceRooms()) {
      for (const permission of ["voice-join", "voice-speak"]) {
        const verdict = this.ports.store.decide(this.ports.serverId, this.ports.voicePubkey, permission, { channel: room.channelId });
        if (!verdict.allow) refusedRooms.push({ name: room.name, permission, reason: verdict.reason });
      }
    }
    return {
      statePublishing: this.key(state, this.statePubkey),
      voice: { ...this.key(state, this.ports.voicePubkey), refusedRooms, screening: screeningOf(state, this.ports.voicePubkey) },
      signingWith: this.kind,
      signerPublicKey: key ? getPublicKey(key) : null,
      changedAt: this.changedAt,
      switches: this.switches,
      policyEvents: this.ports.store.events(this.ports.serverId).length
    };
  }

  features(): string[] {
    const report = this.report();
    const features: string[] = [];
    if (report.statePublishing.standing === "refused" || report.voice.standing === "refused") features.push("bridge-role-refused");
    if (report.voice.refusedRooms.length) features.push("bridge-voice-refused");
    if (report.voice.screening === "voice-key-not-admitted") features.push("bridge-voice-not-admitted");
    if (report.signingWith === "none") features.push("bridge-state-unsigned");
    return features;
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    const report = this.report();
    return [
      { name: "bridge.role_blocked", value: this.features().length ? 1 : 0, kind: "gauge" },
      { name: "bridge.role_signing", value: report.signingWith === "role" ? 1 : 0, kind: "gauge" },
      { name: "bridge.role_refused", value: [report.statePublishing, report.voice].filter((item) => item.standing === "refused").length, kind: "gauge" },
      { name: "bridge.role_voice_unadmitted", value: report.voice.screening === "voice-key-not-admitted" ? 1 : 0, kind: "gauge" },
      { name: "bridge.role_voice_refused_rooms", value: report.voice.refusedRooms.length, kind: "gauge" },
      { name: "bridge.role_signer_switches", value: report.switches, kind: "counter" }
    ];
  }

  private standing(state: PolicyStateLike, pubkey: string): Standing {
    return standingOf(state, pubkey, [...(this.claims.get(pubkey)?.values() ?? [])]);
  }

  private key(state: PolicyStateLike, pubkey: string): KeyReport {
    return { publicKey: pubkey, npub: npubEncode(pubkey), ...this.standing(state, pubkey) };
  }

  private dtag(pubkey: string): string {
    return MEMBER_PREFIX + this.ports.serverId + ":" + pubkey;
  }
}
