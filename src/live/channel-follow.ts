import type { Config } from "../config.js";
import { readListedState, splitList, publishBridgeList } from "./bridge-list.js";
import { publicListFilter } from "./carry-access.js";
import { discordIdOf, type ChannelListState } from "./carry.js";
import { parseChannelState } from "../nostr.js";
import { publishRoomSnapshot } from "./reconcile.js";
import { ownerList } from "./discover.js";
import { discordInventory } from "./inventory.js";
import { bridgeStateKey, ownerHex, publicKeyHex } from "../identity.js";

export const FOLLOW_GAP_MS = 15000;

export interface ListRead {
  ownerMissing?: boolean;
  generated: ChannelListState;
  published: ChannelListState;
}

export interface FollowPorts {
  read(): Promise<ListRead>;
  publish(list: ChannelListState): Promise<unknown>;
  log(message: string, fields: Record<string, unknown>): void;
}

export function entryKeys(list: ChannelListState): string[] {
  return [...list.categories, ...list.channels].map((entry) => ["id", "type", "name", "categoryId", "parentChannelId", "position", "topic", "nsfw"].map((field) => String(entry[field] ?? "")).join("|")).sort();
}

export function listRefusal(read: ListRead): string | null {
  if (read.published.channels.length === 0) return "nothing is published yet; publish the first list with npm run snapshot:reconcile";
  if (read.generated.channels.length === 0) return "discord returned no channel to list";
  if (read.generated.channels.length < read.published.channels.length / 2) return "the new list would drop more than half of the channels";
  return null;
}

export function baselineOf(events: Array<{ pubkey: string; created_at: number; content: string }>, author: string): ChannelListState {
  const newest = events.filter((event) => event.pubkey === author).sort((a, b) => b.created_at - a.created_at)[0];
  return newest ? (parseChannelState(newest.content) as ChannelListState) : { channels: [], categories: [] };
}

export class ChannelListFollow {
  private running = false;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private last = 0;
  checks = 0;
  publications = 0;
  failures = 0;
  refused: string | null = null;
  lastPublishedAt: string | null = null;

  constructor(private readonly ports: FollowPorts, private readonly now: () => number = Date.now) {}

  changed(delayMs: number = 2000): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.check(); }, Math.max(delayMs, this.last + FOLLOW_GAP_MS - this.now()));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async check(): Promise<void> {
    if (this.running) { this.again = true; return; }
    this.running = true;
    try {
      this.checks += 1;
      const read = await this.ports.read();
      const before = entryKeys(read.published);
      const after = entryKeys(read.generated);
      if (before.join("\n") === after.join("\n") && !read.ownerMissing) { this.refused = null; return; }
      this.refused = listRefusal(read);
      if (this.refused) { this.ports.log("channel list not republished", { reason: this.refused }); return; }
      this.last = this.now();
      await this.ports.publish(read.generated);
      this.publications += 1;
      this.lastPublishedAt = new Date(this.now()).toISOString();
      this.ports.log("channel list republished", { channels: read.generated.channels.length, added: after.filter((key) => !before.includes(key)).length, removed: before.filter((key) => !after.includes(key)).length });
    } catch (error) {
      this.failures += 1;
      this.ports.log("channel list not republished", { reason: error instanceof Error ? error.message.slice(0, 200) : String(error) });
    } finally {
      this.running = false;
      if (this.again) { this.again = false; this.changed(); }
    }
  }

  snapshot(): { checks: number; publications: number; failures: number; refused: string | null; lastPublishedAt: string | null } {
    return { checks: this.checks, publications: this.publications, failures: this.failures, refused: this.refused, lastPublishedAt: this.lastPublishedAt };
  }
}

export function liveFollowPorts(config: Config, serverId: string, log: FollowPorts["log"]): FollowPorts {
  let ownerMissing = false;
  return {
    read: async () => {
      const state = await readListedState(config, serverId);
      const filter = await publicListFilter(config, state.ownerEvent ? String(state.ownerEvent.content) : null);
      const split = splitList(filter(ownerList(await discordInventory(config, true))));
      const held = new Set((state.ownerEvent ? parseChannelState(state.ownerEvent.content).channels : []).map((entry) => String((entry as { id?: unknown }).id)));
      ownerMissing = split.owner.channels.some((entry) => discordIdOf(entry.id) !== null && !held.has(String(entry.id)));
      const generated = split.bridge;
      const published = baselineOf(state.bridgeEvents, state.signer === "bridge" ? publicKeyHex(bridgeStateKey(config)) : ownerHex(config));
      return { ownerMissing, generated, published: published as ChannelListState };
    },
    publish: (list) => ownerMissing ? publishRoomSnapshot(config, serverId) : publishBridgeList(config, serverId, list),
    log
  };
}
