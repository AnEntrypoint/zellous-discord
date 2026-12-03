import { BRIDGE_RELAY_FLOOR } from "./config.js";

export interface GatewayState {
  ready: boolean;
  status: number;
  pingMs: number;
  disconnects: number;
  reconnecting: number;
  resumes: number;
  recovering: boolean;
  rebuilds: number;
  lastReadyAt: string | null;
}

export interface RelayState {
  configured: string[];
  connected: string[];
  down: string[];
  blocked: string[];
  quorum: number;
}

export const RELAYS_BELOW_QUORUM = "relays-below-quorum";
export const DISCORD_GATEWAY = "discord-gateway";

export function connectivityFeatures(gateway: GatewayState | null, relays: RelayState | null): string[] {
  const features: string[] = [];
  if (gateway && !gateway.ready) features.push(DISCORD_GATEWAY);
  if (relays && relays.connected.length < Math.min(relays.quorum, relays.configured.length)) features.push(RELAYS_BELOW_QUORUM);
  return features;
}

export function relaysBelowFloor(relays: RelayState, floor: number = BRIDGE_RELAY_FLOOR): boolean {
  return relays.configured.length >= floor && relays.connected.length < floor;
}

export function relayStateFrom(configured: string[], active: string[], readyState: (url: string) => number | undefined, quorum: number, refusing: string[] = []): RelayState {
  const urls = active.length > 0 ? active : configured;
  const blocked = urls.filter((url) => refusing.includes(url));
  const connected = urls.filter((url) => readyState(url) === 1 && !blocked.includes(url));
  return { configured, connected, down: urls.filter((url) => !connected.includes(url)), blocked, quorum };
}
