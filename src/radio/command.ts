import type { RadioSnapshot } from "./controller.js";
import { EPHEMERAL, plainName, type SbInteraction } from "../soundboard/commands.js";

export const RADIO_COMMAND = {
  name: "radio",
  description: "Room radio of the bridged voice channel",
  options: [{ type: 1, name: "status", description: "Station name, whether it is on and the last error" }]
};

const STATES: Record<string, string> = {
  idle: "not playing",
  off: "not playing",
  "not-served": "waiting for the bridge to be in that room",
  starting: "starting",
  playing: "playing",
  backoff: "retrying",
  failed: "stopped after repeated failures",
  blocked: "blocked",
  "decoder-missing": "unavailable, the operator has not installed ffmpeg"
};

export function safeError(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(address)").replace(/\s+/g, " ").trim().slice(0, 200);
}

export function radioStatusText(snapshot: RadioSnapshot, joinLink = ""): string {
  const where = joinLink ? "[Zellous](<" + joinLink + ">)" : "Zellous";
  if (!snapshot.config) {
    const waiting = snapshot.configuredOn > 0 ? "A station is switched on for another voice room; it plays when the bridge is serving that room." : "No station is set for the bridged voice room. A server owner or admin can set one in " + where + ".";
    return waiting + (snapshot.lastError ? "\nLast error: " + safeError(snapshot.lastError) : "");
  }
  return [
    snapshot.config.name ? "Station: **" + plainName(snapshot.config.name) + "**" : "A station is set, without a name.",
    snapshot.config.on ? "Switched on, " + (STATES[snapshot.state] ?? snapshot.state) + "." : "Switched off. A server owner or admin can switch it on in " + where + ".",
    ...(snapshot.lastError ? ["Last error: " + safeError(snapshot.lastError)] : [])
  ].join("\n");
}

export class RadioCommand {
  constructor(private readonly snapshot: () => RadioSnapshot, private readonly joinLink = "") {}

  async handle(interaction: SbInteraction): Promise<void> {
    if (interaction.commandName !== "radio" || !interaction.isChatInputCommand()) return;
    await interaction.reply({ content: radioStatusText(this.snapshot(), this.joinLink), flags: EPHEMERAL });
  }
}
