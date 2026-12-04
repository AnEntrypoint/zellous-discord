import { EPHEMERAL } from "../soundboard/commands.js";
import type { ReportItem, ReportRead } from "./queue.js";

export const MANAGE_MESSAGES_BIT = 8192n;
export const REPORTS_SHOWN = 10;
export const REPORTS_PAUSE_MS = 10000;

export const REPORTS_COMMAND = {
  name: "reports",
  description: "Open Zellous reports, read only",
  default_member_permissions: String(MANAGE_MESSAGES_BIT),
  dm_permission: false
};

export interface ReportInteraction {
  commandName: string;
  guildId: string | null;
  user: { id: string };
  memberPermissions: { has(bit: bigint): boolean } | null;
  isChatInputCommand(): boolean;
  reply(options: { content: string; flags?: number; allowedMentions?: { parse: [] } }): Promise<unknown>;
  deferReply(options: { flags?: number }): Promise<unknown>;
  editReply(options: { content: string; allowedMentions?: { parse: [] } }): Promise<unknown>;
}

export interface ReportCommandOptions {
  guildId: string;
  read(): Promise<ReportRead>;
  copyOf(eventId: string): string | null;
  zellousLink?: string;
  now?: () => number;
}

export const plainReason = (reason: string): string => reason.replace(/[^\p{L}\p{N} -]/gu, "").trim().slice(0, 20) || "other";

function age(seconds: number): string {
  if (seconds < 3600) return Math.max(1, Math.round(seconds / 60)) + " min";
  if (seconds < 172800) return Math.round(seconds / 3600) + " h";
  return Math.round(seconds / 86400) + " days";
}

export function reportsText(items: ReportItem[], copyOf: (eventId: string) => string | null, now: number, zellousLink = ""): string {
  const where = zellousLink ? "[Zellous](<" + zellousLink + ">)" : "Zellous";
  if (items.length === 0) return "No open reports. Reports are read and resolved in " + where + ".";
  const lines = items.slice(0, REPORTS_SHOWN).map((item, index) => {
    const copy = item.eventId ? copyOf(item.eventId) : null;
    const subject = copy ? "message " + copy : (item.eventId ? "a message in Zellous (" + item.eventId.slice(0, 8) + ")" : "a person in Zellous (" + item.pubkey.slice(0, 8) + ")");
    const reasons = [...new Set(item.reports.map((report) => plainReason(report.reason)))].slice(0, 4).join(", ");
    return String(index + 1) + ". " + subject + ": " + reasons + ", " + item.reports.length + (item.reports.length === 1 ? " report" : " reports") + ", " + age(Math.max(0, now / 1000 - item.at)) + " old" + (item.flagged ? ", flagged by a bridge" : "");
  });
  const more = items.length > REPORTS_SHOWN ? ["and " + (items.length - REPORTS_SHOWN) + " more"] : [];
  return [items.length + (items.length === 1 ? " open report item." : " open report items."), ...lines, ...more, "Read only: resolve them in " + where + "."].join("\n").slice(0, 1900);
}

export class ReportsCommand {
  private readonly asked = new Map<string, number>();
  reads = 0;
  refused = 0;

  constructor(private readonly options: ReportCommandOptions) {}

  async handle(interaction: ReportInteraction): Promise<void> {
    if (interaction.commandName !== REPORTS_COMMAND.name || !interaction.isChatInputCommand()) return;
    const quiet = { flags: EPHEMERAL, allowedMentions: { parse: [] as [] } };
    if (interaction.guildId !== this.options.guildId || !interaction.memberPermissions?.has(MANAGE_MESSAGES_BIT)) {
      this.refused += 1;
      await interaction.reply({ content: "Reports are shown to people with Manage Messages in this server.", ...quiet });
      return;
    }
    const now = (this.options.now ?? Date.now)();
    if (now - (this.asked.get(interaction.user.id) ?? -Infinity) < REPORTS_PAUSE_MS) {
      await interaction.reply({ content: "Wait a few seconds before reading the reports again.", ...quiet });
      return;
    }
    this.asked.set(interaction.user.id, now);
    for (const [id, at] of this.asked) if (now - at >= REPORTS_PAUSE_MS) this.asked.delete(id);
    await interaction.deferReply({ flags: EPHEMERAL });
    const read = await this.options.read();
    this.reads += 1;
    await interaction.editReply({ content: read.ok ? reportsText(read.items, this.options.copyOf, now, this.options.zellousLink) : "The reports could not be read from enough relays just now, so no list is shown. Try again later.", allowedMentions: { parse: [] } });
  }
}
