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
  options: { getSubcommand(): string; getString(name: string, required?: boolean): string | null; getInteger?(name: string): number | null; getFocused(): string };
  reply(options: { content: string; flags?: number }): Promise<unknown>;
  deferReply(options: { flags?: number }): Promise<unknown>;
  editReply(options: { content: string }): Promise<unknown>;
  followUp(options: { content: string; allowedMentions?: { parse: [] } }): Promise<unknown>;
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
  joinLink?: string;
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
    { type: 1, name: "list", description: "List the clips you can play", options: [{ type: 4, name: "page", description: "Page number", required: false, min_value: 1 }] },
    { type: 1, name: "play", description: "Play a clip into the bridged voice channel", options: [{ type: 3, name: "clip", description: "Clip name", required: true, autocomplete: true }] },
    { type: 1, name: "stop", description: "Stop the clip that is playing" },
    { type: 1, name: "help", description: "How the soundboard and radio commands work" }
  ]
};

export const EPHEMERAL = 64;
export const LIST_PAGE = 20;

export const SB_HELP = [
  "**Soundboard** (clips are added in Zellous, in the server soundboard)",
  "`/sb list` shows the clips, `/sb list page:2` the next page.",
  "`/sb play` plays one into the voice channel; start typing to pick it.",
  "`/sb stop` stops the clip that is playing.",
  "`/radio status` shows the room radio.",
  "To play or stop, join the voice channel the bridge is serving. Only clips open to everyone can be played from Discord."
].join("\n");

export function sbHelp(joinLink = ""): string {
  return joinLink ? SB_HELP + "\n[Open this server in Zellous](<" + joinLink + ">)" : SB_HELP;
}

const seconds = (ms: number): string => (ms / 1000).toFixed(1) + "s";

export function plainName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f`*_~|<>@\[\]\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "a clip";
}

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

export function closestNames(query: string, names: string[], limit = 3): string[] {
  const wanted = query.trim().toLowerCase().slice(0, 64);
  if (!wanted) return [];
  const scored = [...new Set(names)].map((name) => { const lower = name.toLowerCase().slice(0, 64); return { name, score: lower.includes(wanted) || wanted.includes(lower) ? 0 : distance(wanted, lower) }; });
  return scored.filter((item) => item.score <= Math.max(2, Math.floor(wanted.length / 3))).sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, limit).map((item) => item.name);
}

function repeated(clips: BoardClip[]): Set<string> {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const clip of clips) { const key = clip.name.toLowerCase(); if (seen.has(key)) twice.add(key); seen.add(key); }
  return twice;
}

const shortKey = (clip: BoardClip): string => clip.author.slice(0, 8) + ":" + clip.id;

const REFUSALS: Record<string, string> = {
  NOT_IN_VOICE: "Join the bridged voice channel first.",
  CHANNEL_NOT_BRIDGED: "Your voice channel is not bridged to Zellous.",
  CHANNEL_NOT_SERVED: "The bridge is not serving your voice channel right now."
};

export class SbCommands {
  private readonly lastPlay = new Map<string, number>();
  private readonly limiter: PlayLimiter;
  plays = 0;
  stops = 0;
  interactions = 0;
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
      await interaction.respond(this.choices(interaction.user.id, interaction.options.getFocused()));
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    this.interactions += 1;
    const sub = interaction.options.getSubcommand();
    if (sub === "list") { await interaction.reply({ content: this.listText(interaction.user.id, interaction.options.getInteger?.("page") ?? 1), flags: EPHEMERAL }); return; }
    if (sub === "help") { await interaction.reply({ content: sbHelp(this.options.joinLink), flags: EPHEMERAL }); return; }
    if (sub === "stop") { await interaction.reply({ content: this.stop(interaction.user.id), flags: EPHEMERAL }); return; }
    if (sub === "play") {
      await interaction.deferReply({ flags: EPHEMERAL });
      const before = this.plays;
      const outcome = await this.attempt(interaction.user.id, interaction.options.getString("clip", true) ?? "");
      await interaction.editReply({ content: outcome.text });
      if (outcome.played && this.plays > before) await interaction.followUp({ content: "🔊 <@" + interaction.user.id + "> played **" + plainName(outcome.played) + "**", allowedMentions: { parse: [] } }).catch((error: unknown) => this.log.warn("sb played notice failed", { message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
      return;
    }
    await interaction.reply({ content: "Unknown subcommand. Try /sb help.", flags: EPHEMERAL });
  }

  choices(userId: string, focused: string): Array<{ name: string; value: string }> {
    const focus = focused.toLowerCase();
    const playable = this.board.playable({ kind: "discord", userId });
    const twice = repeated(this.board.clips());
    return playable.filter((clip) => clip.name.toLowerCase().includes(focus) || clip.id.toLowerCase().includes(focus)).slice(0, 25).map((clip) => {
      const shared = twice.has(clip.name.toLowerCase());
      return { name: (clip.name + " · " + seconds(clip.durMs) + (shared ? " · by " + clip.author.slice(0, 8) : "")).slice(0, 100), value: (shared ? shortKey(clip) : clip.name).slice(0, 100) };
    });
  }

  listText(userId: string, page = 1): string {
    const all = this.board.clips();
    if (all.length === 0) return "The soundboard is empty. Clips are added in Zellous" + (this.options.joinLink ? ": [open the server](<" + this.options.joinLink + ">)" : ".");
    const playable = new Set(this.board.playable({ kind: "discord", userId }).map(shortKey));
    const twice = repeated(all);
    const ordered = [...all].sort((a, b) => Number(playable.has(shortKey(b))) - Number(playable.has(shortKey(a))) || a.name.localeCompare(b.name));
    const pages = Math.ceil(ordered.length / LIST_PAGE);
    const shown = Math.min(pages, Math.max(1, Math.floor(page)));
    const lines = ordered.slice((shown - 1) * LIST_PAGE, shown * LIST_PAGE).map((clip) => "- " + plainName(clip.name) + " (" + seconds(clip.durMs) + (twice.has(clip.name.toLowerCase()) ? ", by " + clip.author.slice(0, 8) : "") + ")" + (playable.has(shortKey(clip)) ? "" : " restricted"));
    const head = "Clips, page " + String(shown) + " of " + String(pages) + (shown < pages ? " (`/sb list page:" + String(shown + 1) + "` for more)" : "") + ". Restricted ones cannot be played from Discord.";
    return [head, ...lines].join("\n").slice(0, 1900);
  }

  stop(userId: string): string {
    const where = this.voice.check(userId);
    if (!where.ok) return this.refuse(where.reason, REFUSALS[where.reason] ?? "Not available.");
    if (!this.player.busy()) return "Nothing is playing.";
    this.player.stop();
    this.stops += 1;
    this.log.info("sb stop");
    return "Stopped.";
  }

  private missing(userId: string, query: string, ambiguous: BoardClip[]): string {
    if (ambiguous.length > 1) return "More than one clip is called that: " + ambiguous.slice(0, 5).map((clip) => "`" + shortKey(clip) + "`").join(", ") + ". Pick one from the suggestions.";
    const near = closestNames(query, this.board.playable({ kind: "discord", userId }).map((clip) => clip.name));
    return "No such clip." + (near.length ? " Did you mean " + near.map((name) => "**" + plainName(name) + "**").join(", ") + "?" : " See /sb list.");
  }

  private refuse(reason: string, text: string): string {
    this.refusals += 1;
    this.log.info("sb refused", { reason });
    return text;
  }

  async play(userId: string, query: string): Promise<string> {
    return (await this.attempt(userId, query)).text;
  }

  private async attempt(userId: string, query: string): Promise<{ text: string; played: string | null }> {
    let played: string | null = null;
    const text = await this.run(userId, query, (name) => { played = name; });
    return { text, played };
  }

  private async run(userId: string, query: string, started: (name: string) => void): Promise<string> {
    const where = this.voice.check(userId);
    if (!where.ok) return this.refuse(where.reason, REFUSALS[where.reason] ?? "Not available.");
    const found = this.board.find(query);
    if (!found.clip) return this.refuse(found.ambiguous.length > 1 ? "AMBIGUOUS" : "NOT_FOUND", this.missing(userId, query, found.ambiguous));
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
      started(clip.name);
      return "Playing " + clip.name + ". Use /sb stop to cut it off.";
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
      { name: "sb.stops", value: this.stops, kind: "counter" },
      { name: "sb.interactions", value: this.interactions, kind: "counter" },
      { name: "sb.errors", value: this.errors, kind: "counter" }
    ];
  }
}

export type { BoardClip };
