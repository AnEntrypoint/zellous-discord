export interface RichAttachment {
  url: string;
  mime: string;
  name: string;
  size: number | null;
}

export interface RichSticker {
  id: string;
  name: string;
  format: number;
}

export interface RichEmbed {
  url: string;
  title: string;
  description: string;
  image: string;
}

export interface RichParts {
  content: string;
  attachments: RichAttachment[];
  stickers: RichSticker[];
  embeds: RichEmbed[];
}

export interface TokenLookup {
  user(id: string): string | null;
  channel(id: string): string | null;
  role(id: string): string | null;
}

export const DISCORD_CONTENT_LIMIT = 2000;
const EXCERPT_LIMIT = 80;

const MIME_BY_EXTENSION: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4" };

export function mimeFromUrl(url: string): string {
  const path = url.split(/[?#]/)[0];
  return MIME_BY_EXTENSION[path.slice(path.lastIndexOf(".") + 1).toLowerCase()] ?? "";
}

export function formatTimestamp(seconds: number, style: string): string {
  const date = new Date(seconds * 1000);
  if (!Number.isFinite(date.getTime())) return "an invalid date";
  const iso = date.toISOString();
  const day = iso.slice(0, 10);
  const time = iso.slice(11, style === "T" ? 19 : 16);
  if (style === "d" || style === "D") return day;
  if (style === "t" || style === "T") return time + " UTC";
  return day + " " + time + " UTC";
}

export function renderTokens(text: string, lookup: TokenLookup): string {
  return text
    .replace(/<@!?(\d{17,20})>/g, (_all, id: string) => "@" + (lookup.user(id) ?? "someone"))
    .replace(/<@&(\d{17,20})>/g, (_all, id: string) => "@" + (lookup.role(id) ?? "a role"))
    .replace(/<#(\d{17,20})>/g, (_all, id: string) => "#" + (lookup.channel(id) ?? "a-channel"))
    .replace(/<a?:(\w{1,32}):\d{17,20}>/g, ":$1:")
    .replace(/<\/([\w -]{1,64}):\d{17,20}>/g, "/$1")
    .replace(/<t:(-?\d{1,13})(?::([tTdDfFR]))?>/g, (_all, seconds: string, style: string | undefined) => formatTimestamp(Number(seconds), style ?? "f"));
}

export function stickerUrl(sticker: RichSticker): string {
  if (sticker.format === 3) return "";
  return "https://media.discordapp.net/stickers/" + sticker.id + (sticker.format === 4 ? ".gif" : ".png");
}

export function composeText(parts: RichParts): { content: string; media: RichAttachment | null } {
  const lines: string[] = parts.content.trim() === "" ? [] : [parts.content];
  const media: RichAttachment[] = [];
  const seen = (url: string) => lines.some((line) => line.includes(url));
  for (const item of parts.attachments) {
    if (!item.url || seen(item.url)) continue;
    lines.push(item.url);
    media.push({ ...item, mime: item.mime || mimeFromUrl(item.url) });
  }
  for (const sticker of parts.stickers) {
    const url = stickerUrl(sticker);
    lines.push("[sticker: " + sticker.name + "]" + (url ? " " + url : ""));
    if (url) media.push({ url, mime: sticker.format === 4 ? "image/gif" : "image/png", name: sticker.name, size: null });
  }
  for (const embed of parts.embeds) {
    if (embed.url) {
      if (!seen(embed.url) && parts.content.trim() === "") lines.push((embed.title ? embed.title + " " : "") + embed.url);
      continue;
    }
    if (parts.content.trim() !== "") continue;
    const text = [embed.title, embed.description].filter(Boolean).join(": ");
    if (text) lines.push(text.slice(0, 500));
    if (embed.image && !seen(embed.image)) { lines.push(embed.image); media.push({ url: embed.image, mime: mimeFromUrl(embed.image) || "image/png", name: "image", size: null }); }
  }
  return { content: lines.join("\n"), media: media.find((item) => /^(image|video|audio)\//.test(item.mime)) ?? null };
}

export function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > EXCERPT_LIMIT ? flat.slice(0, EXCERPT_LIMIT - 1) + "…" : flat;
}

export function replyPrefix(name: string, text: string): string {
  return "↪ replying to " + (name || "a message") + (text ? ": " + excerpt(text) : "");
}

export function chunkText(text: string, limit: number = DISCORD_CONTENT_LIMIT): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    const newline = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    let cut = newline >= limit / 2 ? newline : space >= limit / 2 ? space : limit;
    if (cut === limit && /[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut -= 1;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^[\n ]/, "");
  }
  if (rest.trim() !== "") chunks.push(rest);
  return chunks;
}

export function imetaAttachments(tags: string[][]): RichAttachment[] {
  const out: RichAttachment[] = [];
  for (const tag of tags) {
    if (tag[0] !== "imeta") continue;
    const field = (key: string) => tag.slice(1).find((part) => typeof part === "string" && part.startsWith(key + " "))?.slice(key.length + 1) ?? "";
    const url = field("url");
    if (!/^https:\/\/\S+$/i.test(url)) continue;
    out.push({ url, mime: field("m") || mimeFromUrl(url), name: field("alt"), size: Number(field("size")) || null });
  }
  return out;
}

export function withAttachmentUrls(content: string, attachments: Array<{ url: string }>): string {
  const missing = attachments.map((item) => item.url).filter((url) => url && !content.includes(url));
  return [content.trim() === "" ? "" : content, ...missing].filter(Boolean).join("\n");
}

export function parseMentionMap(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of raw.split(",").map((item) => item.trim()).filter(Boolean)) {
    const [alias, id, extra] = entry.split("=").map((part) => part.trim());
    if (!alias || extra !== undefined || !/^\d{17,20}$/.test(id ?? "") || !/^[\w.-]{1,64}$/.test(alias)) throw new Error("BRIDGE_MENTION_MAP entries are alias=discordUserId, got " + entry.slice(0, 40));
    map.set(alias.toLowerCase(), id);
  }
  return map;
}

export function applyMentions(content: string, map: Map<string, string>): { content: string; users: string[] } {
  const users = new Set<string>();
  const out = content.replace(/(^|[\s(])(?:@|nostr:)([\w.-]{1,64})/g, (all, lead: string, alias: string) => {
    const trimmed = alias.replace(/[.-]+$/, "");
    const id = map.get(trimmed.toLowerCase());
    if (!id) return all;
    users.add(id);
    return lead + "<@" + id + ">" + alias.slice(trimmed.length);
  });
  return { content: out, users: [...users].slice(0, 20) };
}

export function reactionForZellous(emoji: { name: string; id: string | null; animated: boolean }): { content: string; tags: string[][] } | null {
  if (!emoji.name && !emoji.id) return null;
  if (!emoji.id) return { content: emoji.name, tags: [] };
  const name = emoji.name || "emoji";
  return { content: ":" + name + ":", tags: [["emoji", name, "https://cdn.discordapp.com/emojis/" + emoji.id + (emoji.animated ? ".gif" : ".png")], ["zdb-emoji", name + ":" + emoji.id]] };
}

export function reactionForDiscord(content: string, tags: string[][], guildEmoji: (name: string) => string | null): string | null {
  const value = content.trim();
  if (value === "" || value === "+") return "👍";
  if (value === "-") return "👎";
  const custom = /^:(\w{1,32}):$/.exec(value);
  if (custom) {
    const bridged = tags.find((tag) => tag[0] === "zdb-emoji" && tag[1]?.startsWith(custom[1] + ":"))?.[1];
    if (bridged && /^\w{1,32}:\d{17,20}$/.test(bridged)) return bridged;
    const id = guildEmoji(custom[1]);
    return id ? custom[1] + ":" + id : null;
  }
  return value.length <= 16 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u.test(value) ? value : null;
}
