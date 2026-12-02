export const DISCORD_SEND_FAILED = "⚠️ This message did not reach Zellous. Edit it to try again, or send it again.";
export const DISCORD_EDIT_FAILED = "⚠️ This edit did not reach Zellous. Edit the message again to retry.";
export const DISCORD_DELETE_FAILED = "⚠️ A message deleted here could not be removed in Zellous. It may still show there.";
export const ZELLOUS_SEND_FAILED = "⚠️ This message did not reach Discord. Edit it to try again, or send it again.";
export const ZELLOUS_EDIT_FAILED = "⚠️ This edit did not reach Discord. Edit the message again to retry.";
export const ZELLOUS_DELETE_FAILED = "⚠️ A message deleted here could not be removed in Discord. It may still show there.";

export function failureText(side: "discord" | "zellous", operation: string): string {
  const [sent, edited, deleted] = side === "discord" ? [DISCORD_SEND_FAILED, DISCORD_EDIT_FAILED, DISCORD_DELETE_FAILED] : [ZELLOUS_SEND_FAILED, ZELLOUS_EDIT_FAILED, ZELLOUS_DELETE_FAILED];
  if (operation === "message.delete") return deleted;
  return operation === "message.correction" ? edited : sent;
}

const GAP_MS = 60000;
const CAP = 500;

export class NoticeLimit {
  private readonly told = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly gapMs: number = GAP_MS) {}

  claim(key: string): boolean {
    const at = this.now();
    if (at - (this.told.get(key) ?? -this.gapMs) < this.gapMs) return false;
    this.told.delete(key);
    this.told.set(key, at);
    while (this.told.size > CAP) this.told.delete(this.told.keys().next().value as string);
    return true;
  }
}
