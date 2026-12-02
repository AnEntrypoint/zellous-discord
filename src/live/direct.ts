export const DIRECT_HINT = "I cannot carry direct messages to Zellous. Write in a bridged channel and it will arrive there. `/sb help` lists the sound commands.";
const REPEAT_MS = 24 * 60 * 60 * 1000;
const CAP = 500;

export class DirectHints {
  private readonly told = new Map<string, number>();
  sent = 0;

  constructor(private readonly now: () => number = Date.now) {}

  claim(userId: string): boolean {
    const at = this.now();
    if (!userId || at - (this.told.get(userId) ?? -REPEAT_MS) < REPEAT_MS) return false;
    this.told.delete(userId);
    this.told.set(userId, at);
    while (this.told.size > CAP) this.told.delete(this.told.keys().next().value as string);
    this.sent += 1;
    return true;
  }
}

export function isDirect(message: { guildId?: string | null }): boolean {
  return message.guildId === null;
}
