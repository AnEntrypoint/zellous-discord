import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const WELCOME_TEXT = [
  "**This channel is bridged to Zellous.**",
  "Both ways: messages, replies, edits, deletes, reactions, files and images, pins as a notice, and @mentions. People writing from Zellous show here under their own name.",
  "Not carried: direct messages, messages inside threads (only that a thread was opened or archived), polls and slash command answers. Stickers cross as a link.",
  "Voice: join a voice channel and the bridge joins too and connects it to the Zellous voice room of the same name.",
  "Soundboard and radio: `/sb help` and `/radio status`."
].join("\n");

export interface WelcomeActions {
  post(channelId: string, text: string): Promise<string>;
  pin(channelId: string, messageId: string): Promise<void>;
}

export class Welcome {
  private readonly done: Record<string, { messageId: string; pinned: boolean }>;
  posted = 0;

  constructor(private readonly path: string, private readonly actions: WelcomeActions, private readonly warn: (message: string, channelId: string) => void = () => undefined, private readonly text: string = WELCOME_TEXT) {
    this.done = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, { messageId: string; pinned: boolean }> : {};
  }

  private persist(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    writeFileSync(this.path + ".tmp", JSON.stringify(this.done), { mode: 0o600 });
    renameSync(this.path + ".tmp", this.path);
  }

  async ensure(channelId: string): Promise<boolean> {
    let entry = this.done[channelId];
    if (entry?.pinned) return false;
    try {
      if (!entry) {
        const messageId = await this.actions.post(channelId, this.text);
        entry = { messageId, pinned: false };
        this.done[channelId] = entry;
        this.posted += 1;
        this.persist();
      }
      await this.actions.pin(channelId, entry.messageId);
      entry.pinned = true;
      this.persist();
      return true;
    } catch (error) {
      this.warn(error instanceof Error ? error.message : String(error), channelId);
      return false;
    }
  }
}
