import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const WELCOME_HEADING = "**This channel is bridged to Zellous.**";

export const WELCOME_TEXT = [
  WELCOME_HEADING,
  "Both ways: messages, replies, edits, deletes, reactions, images and file links, and @mentions. People writing from Zellous show here under their own name.",
  "From Discord only: pins and new or archived threads show in Zellous as a short notice, and stickers as a link.",
  "Not carried: direct messages, what is said inside a thread of this channel, and polls.",
  "Voice: join a voice channel and the bridge joins and connects it to the Zellous voice room of the same name, one voice channel at a time.",
  "Soundboard and radio: `/sb help` and `/radio status`."
].join("\n");

export interface WelcomeActions {
  find?(channelId: string): Promise<string | null>;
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
        const existing = await this.actions.find?.(channelId);
        if (existing) {
          this.done[channelId] = { messageId: existing, pinned: true };
          this.persist();
          return false;
        }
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
