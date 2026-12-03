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
  export const policy: {
    POLICY_KIND: number;
    resolve(options: { events: unknown[]; server: string; now?: number; verify: (event: unknown) => boolean }): unknown;
    decide(options: { events: unknown[]; server: string; now?: number; verify: (event: unknown) => boolean; channel?: string | null; subject: string; permission: string; target?: string | null }): { allow: boolean; reason: string; until: number | null };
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
