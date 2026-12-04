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
  }
  export const policy: {
    PolicyStore: new (options: { relayPool: unknown }) => PolicyStoreLike;
    filters(options: { server: string; state?: unknown }): unknown[];
    health(options: { lastGoodRead: number | null; now: number }): "full" | "reduced" | "closed";
    quorum(relays: number): number;
    PROBE_MS: number;
    isPublic(channels: ReadonlyArray<{ id?: unknown; restricted?: unknown; parentChannelId?: unknown }>, channelId: string): boolean;
    POLICY_KIND: number;
    mayPublishBridgeState(state: PolicyStateLike, pubkey: string): boolean;
    slowmodeOf(state: PolicyStateLike, channel: string): { seconds: number; since: number } | null;
    slowmodeFor(state: PolicyStateLike, subject: string, channel: string): number;
  };
  export const createWireweave: (options: Record<string, unknown>) => unknown;
  export const RelayPool: unknown;
  export const NostrAuth: unknown;
  export const VoiceSession: unknown;
  export const Chat: unknown;
  export const Channels: unknown;
  export const Servers: unknown;
}
