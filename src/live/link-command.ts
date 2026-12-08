import { EPHEMERAL } from "../soundboard/commands.js";
import { keyFrom, unlinkWord, type IdentityLinks } from "./identity-links.js";

const STRING_OPTION = 3;

export const LINK_COMMAND = {
  name: "link",
  description: "Say that a Zellous account is yours",
  dm_permission: false,
  options: [{ type: STRING_OPTION, name: "key", description: "The npub of your Zellous account; leave empty to see your links", required: false }]
};

export const UNLINK_COMMAND = {
  name: "unlink",
  description: "Remove the link to your Zellous accounts",
  dm_permission: false,
  options: [{ type: STRING_OPTION, name: "key", description: "One npub; leave empty for all of them", required: false }]
};

export interface LinkInteraction {
  commandName: string;
  guildId: string | null;
  user: { id: string };
  options: { getString(name: string): string | null };
  isChatInputCommand(): boolean;
  reply(options: { content: string; flags?: number; allowedMentions?: { parse: [] } }): Promise<unknown>;
}

const REFUSALS = { linked: "That account is already linked to you.", "too-many": "You have five linked accounts; /unlink one first.", busy: "Too many links are waiting just now. Try again in half an hour." };

function answer(links: IdentityLinks, interaction: LinkInteraction): string {
  const given = interaction.options.getString("key");
  const key = given === null ? null : keyFrom(given);
  if (given !== null && !key) return "That is not a Zellous public key. Copy the npub from your Zellous profile (never the nsec).";
  const mine = interaction.user.id;
  if (interaction.commandName === UNLINK_COMMAND.name) {
    const result = links.revoke(mine, key);
    return "Removed " + String(result.removed) + " link(s)." + (result.kept ? " " + String(result.kept) + " stay while a ban or timeout lasts." : "");
  }
  if (!key) {
    const keys = links.keysOf(mine);
    return keys.length ? "Linked: " + keys.map((item) => item.slice(0, 8)).join(", ") + ". /unlink removes them." : "No linked account. Use /link with the npub of your Zellous account.";
  }
  const asked = links.ask(mine, key);
  if (!asked.ok) return REFUSALS[asked.reason];
  return "Do this only for your own Zellous account. Within 30 minutes, add this to the About text of that profile and save:\n`" + asked.code + "`\nThe bridge sees it within a minute; you can take the text out afterwards. To undo from Zellous put `" + unlinkWord(mine) + "` there, or use /unlink here. While you are banned or timed out here, the linked account is not carried to Discord.";
}

export async function handleLink(links: IdentityLinks, guildId: string, interaction: LinkInteraction): Promise<void> {
  if (!interaction.isChatInputCommand() || (interaction.commandName !== LINK_COMMAND.name && interaction.commandName !== UNLINK_COMMAND.name)) return;
  const content = interaction.guildId === guildId ? answer(links, interaction) : "This works in the bridged server only.";
  await interaction.reply({ content, flags: EPHEMERAL, allowedMentions: { parse: [] } });
}
