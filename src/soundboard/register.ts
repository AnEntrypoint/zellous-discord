import { discordRequestWithToken } from "../discord-rest.js";
import { SB_COMMAND } from "./commands.js";
import { RADIO_COMMAND } from "../radio/command.js";

export interface SbRegistration {
  registered: boolean;
  error: string | null;
  at: number | null;
}

export const SOUND_COMMANDS: ReadonlyArray<{ name: string }> = [SB_COMMAND, RADIO_COMMAND];

export async function registerSbCommands(token: string, guildId: string, call: typeof discordRequestWithToken = discordRequestWithToken, commands: ReadonlyArray<{ name: string }> = SOUND_COMMANDS): Promise<SbRegistration> {
  try {
    const app = await call(token, "GET", "/oauth2/applications/@me") as { id?: string };
    if (!app?.id || !/^[0-9]{17,20}$/.test(app.id)) return { registered: false, error: "APPLICATION_ID_UNAVAILABLE", at: Date.now() };
    for (const command of commands) await call(token, "POST", "/applications/" + app.id + "/guilds/" + guildId + "/commands", command);
    return { registered: true, error: null, at: Date.now() };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { registered: false, error: message.replace(/[0-9]{17,20}/g, "<id>").slice(0, 160), at: Date.now() };
  }
}
