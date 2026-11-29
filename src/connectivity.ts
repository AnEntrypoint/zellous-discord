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

export function relayStateFrom(configured: string[], active: string[], readyState: (url: string) => number | undefined, quorum: number): RelayState {
  const urls = active.length > 0 ? active : configured;
  const connected = urls.filter((url) => readyState(url) === 1);
  return { configured, connected, down: urls.filter((url) => !connected.includes(url)), quorum };
}
