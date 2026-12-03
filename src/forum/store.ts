import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ForumThreadRecord {
  threadId: string;
  forumId: string;
  postId: string;
  postPubkey: string;
  origin: "discord" | "zellous";
  lastMessageId: string;
}

interface ForumState {
  startedAt: number;
  threads: Record<string, ForumThreadRecord>;
  postToThread: Record<string, string>;
  replies: Record<string, string>;
  mirroredMessages: string[];
  refusedThreads?: string[];
}

export class ForumStore {
  private readonly path: string;
  private state: ForumState;

  constructor(stateDir: string, now: number = Date.now()) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.path = join(stateDir, "forum-map.json");
    this.state = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) as ForumState : { startedAt: now, threads: {}, postToThread: {}, replies: {}, mirroredMessages: [] };
    this.persist();
  }

  private persist(): void {
    writeFileSync(this.path, JSON.stringify(this.state), { mode: 0o600 });
  }

  startedAt(): number {
    return this.state.startedAt;
  }

  thread(threadId: string): ForumThreadRecord | null {
    return this.state.threads[threadId] ?? null;
  }

  threadForPost(postId: string): ForumThreadRecord | null {
    const threadId = this.state.postToThread[postId];
    return threadId ? this.state.threads[threadId] ?? null : null;
  }

  threadRefused(threadId: string): boolean {
    return this.state.refusedThreads?.includes(threadId) ?? false;
  }

  refuseThread(threadId: string): void {
    this.state.refusedThreads = [...(this.state.refusedThreads ?? []), threadId].slice(-5000);
    this.persist();
  }

  rememberThread(record: ForumThreadRecord): void {
    this.state.threads[record.threadId] = record;
    this.state.postToThread[record.postId] = record.threadId;
    this.persist();
  }

  advance(threadId: string, lastMessageId: string): void {
    const record = this.state.threads[threadId];
    if (!record) return;
    record.lastMessageId = lastMessageId;
    this.persist();
  }

  replyMirrored(key: string): boolean {
    return key in this.state.replies;
  }

  rememberReply(key: string, counterpart: string): void {
    this.state.replies[key] = counterpart;
    this.persist();
  }

  messageMirrored(messageId: string): boolean {
    return this.state.mirroredMessages.includes(messageId);
  }

  rememberMirroredMessage(messageId: string): void {
    this.state.mirroredMessages.push(messageId);
    if (this.state.mirroredMessages.length > 5000) this.state.mirroredMessages.splice(0, this.state.mirroredMessages.length - 5000);
    this.persist();
  }

  counts(): { threads: number; replies: number } {
    return { threads: Object.keys(this.state.threads).length, replies: Object.keys(this.state.replies).length };
  }
}
