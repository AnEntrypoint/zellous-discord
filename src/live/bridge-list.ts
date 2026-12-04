import { SimplePool, type Event } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { policy } from "wireweave";
import { BRIDGE_RELAY_QUORUM, type Config } from "../config.js";
import { bridgeSecretKey, bridgeStateKey, ownerHex, publicKeyHex } from "../identity.js";
import { channelStateContent, dtag, parseChannelState, replaceableTimestamp } from "../nostr.js";
import { acquireRelayBudget } from "../relay-budget.js";
import { discordIdOf, markedRestricted, type ChannelListState } from "./carry.js";

export const BRIDGE_POSITION = 10000;

const TYPES = new Set(["text", "voice", "announcement", "forum", "threaded"]);
const CHANNELS_MAX = 200;
const CATEGORIES_MAX = 50;
export const BRIDGE_CONTENT_MAX = 48000;

type Entry = Record<string, unknown>;

interface Library {
  bridgeChannelsDtag(serverId: string): string;
  parseBridgeChannels(content: string): ChannelListState | null;
  mergeBridgeChannels(own: ChannelListState, lists: ChannelListState[]): ChannelListState;
}

const library = await import(new URL("./bridge-channels.js", import.meta.resolve("wireweave")).href) as Library;

export const bridgeListDtag = (serverId: string): string => library.bridgeChannelsDtag(serverId);

function voiceName(entry: Entry): string | null {
  return entry.type === "voice" ? String(entry.name).trim().slice(0, 80).toLowerCase() : null;
}

function movable(entry: Entry): boolean {
  return discordIdOf(entry.id) !== null && String(entry.name ?? "").trim() !== "" && TYPES.has(String(entry.type)) && !markedRestricted(entry);
}

export function listedTopic(topic: unknown): string {
  const probe = library.parseBridgeChannels(JSON.stringify({ channels: [{ id: "probe", name: "probe", type: "text", topic }], categories: [] }));
  return String((probe?.channels[0] as Entry | undefined)?.topic ?? "");
}

function withinSize(channels: Entry[], categories: Entry[]): Entry[] {
  if (Buffer.byteLength(channelStateContent(channels, categories)) <= BRIDGE_CONTENT_MAX) return channels;
  return channels.map((entry) => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "topic")));
}

function bridged(entry: Entry): Entry {
  const position = Number(entry.position);
  const topic = listedTopic(entry.topic);
  return {
    id: String(entry.id),
    name: String(entry.name),
    type: entry.type,
    ...(entry.categoryId ? { categoryId: String(entry.categoryId) } : {}),
    ...(entry.parentChannelId ? { parentChannelId: String(entry.parentChannelId) } : {}),
    ...(Number.isFinite(position) ? { position } : {}),
    ...(topic ? { topic } : {}),
    ...(entry.nsfw === true ? { nsfw: true } : {})
  };
}

export function splitList(list: ChannelListState): { owner: ChannelListState; bridge: ChannelListState } {
  const voices = new Map<string, number>();
  for (const entry of list.channels) {
    const name = voiceName(entry);
    if (name !== null) voices.set(name, (voices.get(name) ?? 0) + 1);
  }
  const channels = list.channels.filter((entry) => movable(entry) && (voices.get(voiceName(entry) ?? "") ?? 0) < 2).slice(0, CHANNELS_MAX);
  const categories = list.categories.filter((entry) => discordIdOf(entry.id) !== null && String(entry.name ?? "").trim() !== "").slice(0, CATEGORIES_MAX);
  const listedCategories = categories.map((entry) => ({ id: String(entry.id), name: String(entry.name), ...(Number.isFinite(Number(entry.position)) ? { position: Number(entry.position) } : {}) }));
  return {
    owner: { channels: list.channels.filter((entry) => !channels.includes(entry)), categories: list.categories.filter((entry) => !categories.includes(entry)) },
    bridge: { channels: withinSize(channels.map(bridged), listedCategories), categories: listedCategories }
  };
}

export interface MergedList extends ChannelListState {
  bridgedIds: Set<string>;
}

export function mergeLists(ownerContent: string | null, bridgeContents: string[]): MergedList {
  const own = ownerContent ? parseChannelState(ownerContent) : { channels: [], categories: [] };
  const lists = bridgeContents.map((content) => library.parseBridgeChannels(content)).filter((list): list is ChannelListState => list !== null);
  const merged = library.mergeBridgeChannels(own as ChannelListState, lists);
  return { ...merged, bridgedIds: new Set([...merged.channels, ...merged.categories].filter((entry) => entry.bridged === true).map((entry) => String(entry.id))) };
}

export interface ListSigner {
  role: "owner" | "bridge";
  key: Uint8Array;
}

function ownerSigningKey(config: Config): Uint8Array | null {
  if (!config.bridgePrivateKeyHex) return null;
  const key = bridgeSecretKey(config);
  return publicKeyHex(key) === ownerHex(config) ? key : null;
}

export function listSigner(config: Config, serverId: string, policyEvents: Event[]): ListSigner {
  const stateKey = bridgeStateKey(config);
  const state = policy.resolve({ events: policyEvents, server: serverId, verify: verifyEvent });
  if (policy.mayPublishBridgeChannels(state, publicKeyHex(stateKey))) return { role: "bridge", key: stateKey };
  const owner = ownerSigningKey(config);
  if (!owner) throw new Error("no key may publish the bridge channel list: the bridge key holds no bridge role and the owner key is missing");
  return { role: "owner", key: owner };
}

async function newest(pool: SimplePool, config: Config, authors: string[], d: string): Promise<Event[]> {
  const events = await pool.querySync(config.nostrRelays, { kinds: [30078], authors, "#d": [d] }, { maxWait: 8000 });
  const byAuthor = new Map<string, Event>();
  for (const event of events.sort((a, b) => b.created_at - a.created_at)) if (!byAuthor.has(event.pubkey)) byAuthor.set(event.pubkey, event);
  return [...byAuthor.values()];
}

async function rolePolicy(pool: SimplePool, config: Config, serverId: string): Promise<Event[]> {
  const owner = serverId.split(":")[0];
  return pool.querySync(config.nostrRelays, { kinds: [30078], authors: [owner], "#d": [dtag("member", serverId, publicKeyHex(bridgeStateKey(config)))] }, { maxWait: 8000 });
}

export interface ListedState extends MergedList {
  ownerEvent: Event | null;
  bridgeEvents: Event[];
  signer: "owner" | "bridge";
}

export async function readListedState(config: Config, serverId: string): Promise<ListedState> {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  try {
    const owner = ownerHex(config);
    const signer = listSigner(config, serverId, await rolePolicy(pool, config, serverId));
    const authors = signer.role === "bridge" ? [owner, publicKeyHex(signer.key)] : [owner];
    const [ownerEvent = null] = await newest(pool, config, [owner], dtag("channels", serverId));
    const bridgeEvents = await newest(pool, config, authors, bridgeListDtag(serverId));
    return { ...mergeLists(ownerEvent?.content ?? null, bridgeEvents.map((event) => event.content)), ownerEvent, bridgeEvents, signer: signer.role };
  } finally {
    pool.destroy();
  }
}

export interface BridgeListPublication {
  signer: "owner" | "bridge";
  eventId: string;
  accepted: number;
  channels: number;
  categories: number;
  retiredOwnerCopy: boolean;
}

async function publish(pool: SimplePool, config: Config, key: Uint8Array, serverId: string, content: string, previous: number): Promise<{ eventId: string; accepted: number }> {
  const event = finalizeEvent({ kind: 30078, created_at: replaceableTimestamp(previous), tags: [["d", bridgeListDtag(serverId)]], content }, key);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.allSettled(pool.publish(config.nostrRelays, event));
  const accepted = settled.filter((entry) => entry.status === "fulfilled").length;
  const quorum = Math.min(BRIDGE_RELAY_QUORUM, config.nostrRelays.length);
  if (accepted < quorum) throw new Error("bridge channel list accepted by " + accepted + " relays, below " + quorum + "; the owner list is left as it was");
  return { eventId: event.id, accepted };
}

export async function publishBridgeList(config: Config, serverId: string, list: ChannelListState): Promise<BridgeListPublication> {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  try {
    const owner = ownerHex(config);
    const signer = listSigner(config, serverId, await rolePolicy(pool, config, serverId));
    const author = publicKeyHex(signer.key);
    const previous = await newest(pool, config, [owner, author], bridgeListDtag(serverId));
    const at = (pubkey: string): number => previous.find((event) => event.pubkey === pubkey)?.created_at ?? 0;
    const published = await publish(pool, config, signer.key, serverId, channelStateContent(list.channels, list.categories), at(author));
    const ownerCopy = previous.find((event) => event.pubkey === owner);
    const ownerKey = signer.role === "bridge" ? ownerSigningKey(config) : null;
    const retire = Boolean(ownerKey && ownerCopy && parseChannelState(ownerCopy.content).channels.length > 0);
    if (retire && ownerKey) await publish(pool, config, ownerKey, serverId, channelStateContent([], []), at(owner));
    return { signer: signer.role, ...published, channels: list.channels.length, categories: list.categories.length, retiredOwnerCopy: retire };
  } finally {
    pool.destroy();
  }
}
