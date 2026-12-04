import { policy } from "wireweave";

export type CarryReason = "carried" | "hidden-on-discord" | "marked-restricted" | "not-listed" | "unknown";

export interface ListedChannel {
  id?: unknown;
  restricted?: unknown;
  parentChannelId?: unknown;
  memberThread?: unknown;
  bridged?: unknown;
}

export interface DiscordChannelAccess {
  id: string;
  type: number;
  permission_overwrites?: Array<{ id: string; type: number; allow: string; deny: string }>;
}

export interface CarryPorts {
  discord(): Promise<Map<string, boolean>>;
  list(): ListedChannel[];
  changed?(notCarried: Array<{ id: string; reason: CarryReason }>): void;
  failed?(message: string): void;
}

const VIEW_CHANNEL = 1024n;
const ADMINISTRATOR = 8n;
const LISTED = /^room-([0-9]{17,20})$/;

export function everyoneSees(guildId: string, everyonePermissions: string, channel: DiscordChannelAccess): boolean {
  let bits = BigInt(everyonePermissions);
  if (bits & ADMINISTRATOR) return true;
  const overwrite = (channel.permission_overwrites ?? []).find((entry) => entry.id === guildId && entry.type === 0);
  if (overwrite) bits = (bits & ~BigInt(overwrite.deny)) | BigInt(overwrite.allow);
  return (bits & VIEW_CHANNEL) === VIEW_CHANNEL;
}

export function markedRestricted(entry: ListedChannel): boolean {
  return entry.restricted !== undefined && entry.restricted !== null && entry.restricted !== false;
}

export function listedMarks(entries: ListedChannel[]): Map<string, boolean> {
  const marks = new Map<string, boolean>();
  for (const entry of entries) {
    const id = entry.memberThread ? undefined : LISTED.exec(String(entry.id ?? ""))?.[1];
    if (id) marks.set(id, markedRestricted(entry) || !policy.isPublic(entries, String(entry.id)));
  }
  return marks;
}

export interface ChannelListState {
  channels: Array<Record<string, unknown>>;
  categories: Array<Record<string, unknown>>;
}

const SNOWFLAKE = /^(?:room-)?([0-9]{17,20})$/;

export function discordIdOf(value: unknown): string | null {
  return SNOWFLAKE.exec(String(value ?? ""))?.[1] ?? null;
}

function ownEntries(generated: Array<Record<string, unknown>>, previous: ListedChannel[]): Array<Record<string, unknown>> {
  const present = new Set(generated.map((entry) => String(entry.id)));
  return (previous as Array<Record<string, unknown>>).filter((entry) => discordIdOf(entry.id) === null && entry.id !== "general" && !present.has(String(entry.id)));
}

export function publicList(list: ChannelListState, access: Map<string, boolean>, previous: ListedChannel[], previousCategories: ListedChannel[] = []): ChannelListState {
  const open = (value: unknown): boolean => { const id = discordIdOf(value); return id === null || access.get(id) === true; };
  const categories = list.categories.filter((category) => open(category.id));
  const keptCategories = new Set(categories.map((category) => String(category.id)));
  const before = new Map(previous.filter(markedRestricted).map((entry) => [String(entry.id), entry.restricted]));
  const channels = list.channels.filter((channel) => open(channel.id) && open(channel.parentChannelId)).map((channel) => {
    const categoryId = channel.categoryId && !keptCategories.has(String(channel.categoryId)) && !open(channel.categoryId) ? null : channel.categoryId;
    const mark = before.get(String(channel.id));
    return { ...channel, ...(categoryId === channel.categoryId ? {} : { categoryId }), ...(mark === undefined ? {} : { restricted: mark }) };
  });
  return { channels: [...channels, ...ownEntries(channels, previous)], categories: [...categories, ...ownEntries(categories, previousCategories)] };
}

export class CarryGate {
  private visible: Map<string, boolean> | null = null;
  private reported = "";
  refreshFailures = 0;

  constructor(private readonly ports: CarryPorts) {}

  reason(discordId: string): CarryReason {
    if (!this.visible) return "unknown";
    const seen = this.visible.get(discordId);
    if (seen === false) return "hidden-on-discord";
    const marks = listedMarks(this.ports.list());
    if (marks.size === 0 || seen === undefined) return "unknown";
    const marked = marks.get(discordId);
    if (marked === undefined) return "not-listed";
    return marked ? "marked-restricted" : "carried";
  }

  carries(discordId: string): boolean {
    return this.reason(discordId) === "carried";
  }

  known(): boolean {
    return this.visible !== null && listedMarks(this.ports.list()).size > 0;
  }

  notCarried(): Array<{ id: string; reason: CarryReason }> {
    const ids = new Set([...(this.visible?.keys() ?? []), ...listedMarks(this.ports.list()).keys()]);
    return [...ids].sort().map((id) => ({ id, reason: this.reason(id) })).filter((item) => item.reason !== "carried");
  }

  async refresh(): Promise<boolean> {
    try {
      this.visible = await this.ports.discord();
    } catch (error) {
      this.refreshFailures += 1;
      this.ports.failed?.(error instanceof Error ? error.message : String(error));
      return false;
    }
    this.announce();
    return true;
  }

  listedHidden(): string[] {
    return [...listedMarks(this.ports.list()).keys()].filter((id) => this.visible?.get(id) === false).sort();
  }

  announce(): void {
    const closed = this.notCarried();
    const key = this.known() ? closed.map((item) => item.id + ":" + item.reason).join() : "unknown";
    if (key === this.reported) return;
    this.reported = key;
    this.ports.changed?.(closed);
  }

  snapshot(): { known: boolean; carried: number; notCarried: Array<{ id: string; reason: CarryReason }>; listedHidden: string[]; refreshFailures: number } {
    const closed = this.notCarried();
    const total = new Set([...(this.visible?.keys() ?? []), ...listedMarks(this.ports.list()).keys()]).size;
    return { known: this.known(), carried: total - closed.length, notCarried: closed, listedHidden: this.listedHidden(), refreshFailures: this.refreshFailures };
  }
}
