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
    decide(serverId: string, subject: string, permission: string, options?: { channel?: string | null; target?: string | null }): { allow: boolean; reason: string; until: number | null };
    events(serverId: string): unknown[];
  }
  export const policy: {
    PolicyStore: new (options: { relayPool: unknown }) => PolicyStoreLike;
    filters(options: { server: string; state?: unknown }): unknown[];
  };
  export const createWireweave: (options: Record<string, unknown>) => unknown;
  export const RelayPool: unknown;
  export const NostrAuth: unknown;
  export const VoiceSession: unknown;
  export const Chat: unknown;
  export const Channels: unknown;
  export const Servers: unknown;
}
