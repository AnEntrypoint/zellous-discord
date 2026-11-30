import type { SoundboardBoard } from "./board.js";
import type { ClipPlayer } from "./player.js";
import { decodeClip, fetchBlob } from "./media.js";
import { resolveDecoder } from "../radio/decoder.js";
import { applyGain } from "../radio/controller.js";
import type { BoardClip } from "../radio/schema.js";
import { PlayLimiter } from "./enforce.js";

export interface SbInteraction {
  commandName: string;
  user: { id: string };
  isChatInputCommand(): boolean;
  isAutocomplete(): boolean;
  options: { getSubcommand(): string; getString(name: string, required?: boolean): string | null; getFocused(): string };
  reply(options: { content: string; flags?: number }): Promise<unknown>;
  respond(choices: Array<{ name: string; value: string }>): Promise<unknown>;
}

export interface SbVoice {
  check(userId: string): { ok: true; channel: string } | { ok: false; reason: string };
}

export interface SbLog {
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
}

export interface SbOptions {
  binary: string;
  allowPrivate: boolean;
  cooldownMs: number;
  fetchTimeoutMs: number;
  senderPubkey?: string;
  roomCooldownMs?: number;
  roomWindowMs?: number;
  roomMaxPlays?: number;
  fetchBlobImpl?: typeof fetchBlob;
  decodeImpl?: typeof decodeClip;
  now?: () => number;
}

export const SB_COMMAND = {
  name: "sb",
  description: "Soundboard for the bridged voice channel",
  options: [
    { type: 1, name: "list", description: "List the clips you can play" },
    { type: 1, name: "play", description: "Play a clip into the bridged voice channel", options: [{ type: 3, name: "clip", description: "Clip name or id", required: true, autocomplete: true }] }
  ]
};

const EPHEMERAL = 64;

const REFUSALS: Record<string, string> = {
  NOT_IN_VOICE: "Join the bridged voice channel first.",
  CHANNEL_NOT_BRIDGED: "Your voice channel is not bridged to Zellous.",
  CHANNEL_NOT_SERVED: "The bridge is not serving your voice channel right now."
};

export class SbCommands {
  private readonly lastPlay = new Map<string, number>();
  private readonly limiter: PlayLimiter;
  plays = 0;
  refusals = 0;
  errors = 0;
  private readonly now: () => number;

  constructor(private readonly board: SoundboardBoard, private readonly voice: SbVoice, private readonly player: ClipPlayer, private readonly log: SbLog, private readonly options: SbOptions) {
    this.now = options.now ?? Date.now;
    this.limiter = new PlayLimiter({ cooldownMs: options.roomCooldownMs ?? 2500, windowMs: options.roomWindowMs ?? 10000, maxPlays: options.roomMaxPlays ?? 6 });
  }

  private sender(): string {
    return this.options.senderPubkey ?? "bridge";
  }

  async handle(interaction: SbInteraction): Promise<void> {
    if (interaction.commandName !== "sb") return;
    if (interaction.isAutocomplete()) {
      const focus = interaction.options.getFocused().toLowerCase();
      const choices = this.board.playable({ kind: "discord", userId: interaction.user.id }).filter((clip) => clip.name.toLowerCase().includes(focus) || clip.id.toLowerCase().includes(focus)).slice(0, 25).map((clip) => ({ name: (clip.name + " (" + clip.id + ")").slice(0, 100), value: (clip.author.slice(0, 8) + ":" + clip.id).slice(0, 100) }));
      await interaction.respond(choices);
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    const sub = interaction.options.getSubcommand();
    if (sub === "list") { await interaction.reply({ content: this.listText(interaction.user.id), flags: EPHEMERAL }); return; }
    if (sub === "play") { await interaction.reply({ content: await this.play(interaction.user.id, interaction.options.getString("clip", true) ?? ""), flags: EPHEMERAL }); return; }
    await interaction.reply({ content: "Unknown subcommand.", flags: EPHEMERAL });
  }

  listText(userId: string): string {
    const all = this.board.clips();
    if (all.length === 0) return "The soundboard is empty.";
    const playable = new Set(this.board.playable({ kind: "discord", userId }).map((clip) => clip.author + ":" + clip.id));
    const lines = all.slice(0, 40).map((clip) => (playable.has(clip.author + ":" + clip.id) ? "- " : "- (restricted) ") + clip.name + " [" + clip.id + "] " + (clip.durMs / 1000).toFixed(1) + "s");
    return ["Clips (restricted ones cannot be played from Discord):", ...lines].join("\n").slice(0, 1900);
  }

  private refuse(reason: string, text: string): string {
    this.refusals += 1;
    this.log.info("sb refused", { reason });
    return text;
  }

  async play(userId: string, query: string): Promise<string> {
    const where = this.voice.check(userId);
    if (!where.ok) return this.refuse(where.reason, REFUSALS[where.reason] ?? "Not available.");
    const found = this.board.find(query);
    if (!found.clip) return this.refuse(found.ambiguous.length > 1 ? "AMBIGUOUS" : "NOT_FOUND", found.ambiguous.length > 1 ? "More than one clip matches; pick one from the suggestions." : "No such clip.");
    const clip = found.clip;
    if (!this.board.playable({ kind: "discord", userId }).some((item) => item.author === clip.author && item.id === clip.id)) return this.refuse("NOT_ALLOWED", "You are not allowed to play that clip from Discord.");
    if (this.options.senderPubkey && this.board.isMuted(this.options.senderPubkey)) return this.refuse("MUTED", "The soundboard is muted by a moderator.");
    const last = this.lastPlay.get(userId) ?? 0;
    if (this.now() - last < this.options.cooldownMs) return this.refuse("COOLDOWN", "Slow down a moment.");
    const verdict = this.limiter.check(this.sender(), this.now(), 0);
    if (!verdict.ok) return verdict.reason === "cooldown" ? this.refuse("ROOM_COOLDOWN", "Slow down a moment.") : this.refuse("ROOM_BUSY", "The room is busy, try again in a few seconds.");
    if (this.player.busy()) return this.refuse("BUSY", "A clip is already playing.");
    const binary = resolveDecoder(this.options.binary);
    if (!binary) return this.refuse("DECODER_MISSING", "Clips cannot be decoded here: the operator has not installed ffmpeg.");
    this.lastPlay.set(userId, this.now());
    try {
      const bytes = await (this.options.fetchBlobImpl ?? fetchBlob)(clip.url, clip.sha256, { allowPrivate: this.options.allowPrivate, timeoutMs: this.options.fetchTimeoutMs });
      const decoded = await (this.options.decodeImpl ?? decodeClip)(binary, bytes);
      if (decoded.length < 3840) throw new Error("CLIP_TOO_SHORT");
      const pcm = applyGain(decoded, clip.volume);
      const recheck = this.voice.check(userId);
      if (!recheck.ok) return this.refuse(recheck.reason, REFUSALS[recheck.reason] ?? "Not available.");
      const playing = this.player.play(pcm);
      if (!playing) return this.refuse("BUSY", "A clip is already playing.");
      this.plays += 1;
      this.limiter.admit(this.sender(), this.now());
      this.log.info("sb play", { clip: clip.author.slice(0, 8) + ":" + clip.id, ms: Math.round(pcm.length / 192) });
      void playing;
      return "Playing " + clip.name + ".";
    } catch (error) {
      this.errors += 1;
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn("sb play failed", { clip: clip.author.slice(0, 8) + ":" + clip.id, message: message.slice(0, 120) });
      return "That clip could not be played (" + message.split(":")[0].slice(0, 40) + ").";
    }
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "sb.plays", value: this.plays, kind: "counter" },
      { name: "sb.refusals", value: this.refusals, kind: "counter" },
      { name: "sb.errors", value: this.errors, kind: "counter" }
    ];
  }
}

export type { BoardClip };
