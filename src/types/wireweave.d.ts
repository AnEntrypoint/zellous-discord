declare module "wireweave/wireweave" {
  export const createWireweave: (options: Record<string, unknown>) => unknown;
}

declare module "wireweave/bans" {
  export const Bans: new (options: Record<string, unknown>) => unknown;
}

declare module "wireweave/relay-pool" {
  export const RelayPool: new (options: Record<string, unknown>) => unknown;
}

declare module "wireweave" {
  export const reports: {
    reportFilters(serverId: string): unknown[];
    queueOf(options: { events: unknown[]; serverId: string; mayResolve(pubkey: string, target: string): boolean; isFlagger(pubkey: string): boolean; now: number }): unknown[];
  };
  export interface PolicyStoreLike extends EventTarget {
    subscribe(serverId: string, holder: string): void;
    unsubscribe(serverId: string, holder: string): void;
    decide(serverId: string, subject: string, permission: string, options?: { channel?: string | null; target?: string | null; joinedAt?: number | null }): { allow: boolean; reason: string; until: number | null };
    events(serverId: string): unknown[];
    state(serverId: string): PolicyStateLike;
    ingest(serverId: string, event: unknown): boolean;
  }
  export interface PolicyStateLike {
    owner: string;
    banned: Set<string>;
    members: Map<string, string[]>;
    admitted: Map<string, unknown>;
    bots: Map<string, unknown>;
    rules: { screening?: { since: number }; automod?: { action: string; burst?: { count: number; seconds: number } | null }; verification?: number; slowmode?: Map<string, { seconds: number; since: number }> };
  }
  export const policy: {
    PolicyStore: new (options: { relayPool: unknown }) => PolicyStoreLike;
    filters(options: { server: string; state?: unknown }): unknown[];
    health(options: { lastGoodRead: number | null; now: number }): "full" | "reduced" | "closed";
    quorum(relays: number): number;
    PROBE_MS: number;
    isPublic(channels: ReadonlyArray<{ id?: unknown; restricted?: unknown; parentChannelId?: unknown }>, channelId: string): boolean;
    POLICY_KIND: number;
    MODERATION: Readonly<Record<string, string>>;
    BITS: readonly string[];
    mayPublishBridgeState(state: PolicyStateLike, pubkey: string): boolean;
    mayPublishBridgeChannels(state: PolicyStateLike, pubkey: string): boolean;
    botBridged(state: PolicyStateLike, key: string, channel: string, atSec: number): boolean;
    botAllows(state: PolicyStateLike, key: string, channel: string, atSec: number, options: { goodAsOf: number | null }): boolean;
    botHidden(state: PolicyStateLike, channel: string, messages: Array<{ id: string; userId: string; timestamp: number }>, options: { goodAsOf: number | null }): Set<string>;
    botGrantTemplate(options: Record<string, unknown>): { kind: number; created_at: number; tags: string[][]; content: string };
    botDeclaration(options: { server: string; bot: string; now: number }): { kind: number; created_at: number; tags: string[][]; content: string };
    resolve(options: { events: unknown[]; server: string; verify: (event: never) => boolean; now?: number }): PolicyStateLike;
    slowmodeOf(state: PolicyStateLike, channel: string): { seconds: number; since: number } | null;
    slowmodeFor(state: PolicyStateLike, subject: string, channel: string): number;
    decide(options: { state: PolicyStateLike; subject: string; permission: string; channel?: string | null }): { allow: boolean; reason: string };
    deniedSince(options: { state: PolicyStateLike; subject: string; permission: string; channel?: string | null }): number | null;
    workOwed(state: PolicyStateLike, subject: string, channel?: string | null): number;
    workDone(id: string, bits: number): boolean;
    workMissing(state: PolicyStateLike, subject: string, channel: string | null, id: string, atSec: number): boolean;
    automodRule(state: PolicyStateLike, message: { pubkey: string; content: string; at: number; channel?: string | null; recent?: number[] }): string;
    admissionTag(server: string): string;
    createState(server: string): PolicyStateLike;
    SLOWMODE_MAX_S: number;
  };
  export const createWireweave: (options: Record<string, unknown>) => unknown;
  export const RelayPool: unknown;
  export const NostrAuth: unknown;
  export const VoiceSession: unknown;
  export const Chat: unknown;
  export const Channels: unknown;
  export const Servers: unknown;
}
