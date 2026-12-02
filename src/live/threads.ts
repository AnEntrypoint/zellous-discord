export const PUBLIC_THREAD_TYPES = new Set([10, 11]);

export interface ThreadShape {
  type?: number;
  parentId?: string | null;
  guildId?: string | null;
  locked?: boolean | null;
  name?: string | null;
  isThread?: () => boolean;
}

export interface ThreadScope {
  threadId: string;
  parentId: string;
  name: string;
}

export function isThreadChannel(channel: unknown): channel is ThreadShape {
  const probe = channel as ThreadShape | null | undefined;
  return typeof probe?.isThread === "function" && probe.isThread();
}

export function isPublicThread(thread: ThreadShape): boolean {
  return PUBLIC_THREAD_TYPES.has(Number(thread.type));
}

export function mirrorScope(threadId: string, thread: ThreadShape, guildId: string, parentType: (parentId: string) => string | null): ThreadScope | null {
  const parentId = String(thread.parentId ?? "");
  if (!isPublicThread(thread) || thread.locked !== false || thread.guildId !== guildId || !parentId) return null;
  const kind = parentType(parentId);
  if (kind !== "text" && kind !== "announcement") return null;
  return { threadId, parentId, name: String(thread.name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || "thread" };
}

export function threadContent(guildId: string, scope: ThreadScope, messageId: string, content: string): string {
  return "🧵 " + scope.name + ": " + content + "\nhttps://discord.com/channels/" + guildId + "/" + scope.threadId + "/" + messageId;
}
