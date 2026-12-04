export const GAP_MAX_DELETES = 20;
export const GAP_MAX_REACTIONS = 40;
export const GAP_FETCH = 100;

export interface GapReaction {
  userId: string;
  emoji: string;
}

export interface GapMessage {
  id: string;
  editedTimestamp?: number | null;
}

export interface GapPorts<T extends GapMessage> {
  places(): Promise<string[]>;
  recent(place: string): Promise<T[]>;
  mirrored(place: string): string[];
  linked(messageId: string): boolean;
  gone(place: string, messageId: string): Promise<boolean>;
  actual(message: T): Promise<GapReaction[] | null>;
  bridged(messageId: string): GapReaction[];
  edit(message: T): Promise<void>;
  remove(place: string, messageId: string): Promise<void>;
  defer?(place: string, messageId: string): void;
  react(place: string, message: T, reaction: GapReaction, removed: boolean): Promise<void>;
  failed(place: string, message: string): void;
}

export interface GapResult {
  edits: number;
  deletes: number;
  reactions: number;
}

export function deleteCandidates(mirrored: string[], fetched: string[], whole: boolean): string[] {
  const present = new Set(fetched);
  const oldest = fetched.reduce<bigint | null>((low, id) => (low === null || BigInt(id) < low ? BigInt(id) : low), null);
  return mirrored.filter((id) => !present.has(id) && (whole || (oldest !== null && BigInt(id) > oldest)));
}

export function reactionChanges(actual: GapReaction[], bridged: GapReaction[]): { added: GapReaction[]; removed: GapReaction[] } {
  const key = (item: GapReaction): string => item.userId + "|" + item.emoji;
  const now = new Set(actual.map(key));
  const before = new Set(bridged.map(key));
  return { added: actual.filter((item) => !before.has(key(item))), removed: bridged.filter((item) => !now.has(key(item))) };
}

export async function replayGap<T extends GapMessage>(stoppedAt: number, ports: GapPorts<T>): Promise<GapResult> {
  const result: GapResult = { edits: 0, deletes: 0, reactions: 0 };
  for (const place of await ports.places()) {
    try {
      const recent = await ports.recent(place);
      for (const message of recent) {
        if (!ports.linked(message.id)) continue;
        if (Number(message.editedTimestamp ?? 0) > stoppedAt) { await ports.edit(message); result.edits += 1; }
        if (result.reactions >= GAP_MAX_REACTIONS) continue;
        const actual = await ports.actual(message);
        if (actual === null) continue;
        const changes = reactionChanges(actual, ports.bridged(message.id));
        for (const item of changes.added) { await ports.react(place, message, item, false); result.reactions += 1; }
        for (const item of changes.removed) { await ports.react(place, message, item, true); result.reactions += 1; }
      }
      for (const id of deleteCandidates(ports.mirrored(place), recent.map((message) => message.id), recent.length < GAP_FETCH)) {
        if (result.deletes >= GAP_MAX_DELETES) { ports.defer?.(place, id); continue; }
        if (!await ports.gone(place, id)) continue;
        await ports.remove(place, id);
        result.deletes += 1;
      }
    } catch (error) {
      ports.failed(place, error instanceof Error ? error.message : String(error));
    }
  }
  return result;
}
