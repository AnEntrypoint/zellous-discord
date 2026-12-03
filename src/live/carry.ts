export type CarryReason = "carried" | "hidden-on-discord" | "marked-restricted" | "not-listed" | "unknown";

export interface ListedChannel {
  id?: unknown;
  restricted?: unknown;
  memberThread?: unknown;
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
    if (id) marks.set(id, markedRestricted(entry));
  }
  return marks;
}

export function withRestrictedMarks(channels: Array<Record<string, unknown>>, hidden: Set<string>, previous: ListedChannel[]): Array<Record<string, unknown>> {
  const before = new Map(previous.filter(markedRestricted).map((entry) => [String(entry.id), entry.restricted]));
  return channels.map((channel) => {
    const id = String(channel.id);
    if (before.has(id)) return { ...channel, restricted: before.get(id) };
    return hidden.has(LISTED.exec(id)?.[1] ?? "") ? { ...channel, restricted: true } : channel;
  });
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

  announce(): void {
    const closed = this.notCarried();
    const key = this.known() ? closed.map((item) => item.id + ":" + item.reason).join() : "unknown";
    if (key === this.reported) return;
    this.reported = key;
    this.ports.changed?.(closed);
  }

  snapshot(): { known: boolean; carried: number; notCarried: Array<{ id: string; reason: CarryReason }>; refreshFailures: number } {
    const closed = this.notCarried();
    const total = new Set([...(this.visible?.keys() ?? []), ...listedMarks(this.ports.list()).keys()]).size;
    return { known: this.known(), carried: total - closed.length, notCarried: closed, refreshFailures: this.refreshFailures };
  }
}
