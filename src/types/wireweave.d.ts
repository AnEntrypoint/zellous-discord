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
  export const createWireweave: (options: Record<string, unknown>) => unknown;
  export const RelayPool: unknown;
  export const NostrAuth: unknown;
  export const VoiceSession: unknown;
  export const Chat: unknown;
  export const Channels: unknown;
  export const Servers: unknown;
}
