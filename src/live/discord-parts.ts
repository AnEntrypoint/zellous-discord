import type { RichEmbed, RichParts } from "./render.js";

interface Collection<T> {
  values(): Iterable<T>;
}

interface EmbedLike {
  url?: string | null;
  title?: string | null;
  description?: string | null;
  image?: { url?: string | null } | null;
}

export interface MessageBody {
  content?: string | null;
  attachments?: Collection<{ url?: string; contentType?: string | null; content_type?: string; name?: string | null; filename?: string; size?: number }> | Array<{ url?: string; contentType?: string | null; content_type?: string; name?: string | null; filename?: string; size?: number }> | null;
  stickers?: Collection<{ id?: string; name?: string; format?: number }> | null;
  sticker_items?: Array<{ id?: string; name?: string; format_type?: number }> | null;
  embeds?: EmbedLike[] | null;
}

function list<T>(value: Collection<T> | T[] | null | undefined): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : Array.from(value.values());
}

export function messageParts(body: MessageBody): RichParts {
  const embeds: RichEmbed[] = (body.embeds ?? []).map((embed) => ({ url: String(embed.url ?? ""), title: String(embed.title ?? ""), description: String(embed.description ?? ""), image: String(embed.image?.url ?? "") }));
  return {
    content: String(body.content ?? ""),
    attachments: list(body.attachments).map((item) => ({ url: String(item.url ?? ""), mime: String(item.contentType ?? item.content_type ?? "").split(";")[0], name: String(item.name ?? item.filename ?? ""), size: item.size ?? null })),
    stickers: [...list(body.stickers).map((item) => ({ id: String(item.id ?? ""), name: String(item.name ?? "sticker"), format: Number(item.format ?? 1) })), ...(body.sticker_items ?? []).map((item) => ({ id: String(item.id ?? ""), name: String(item.name ?? "sticker"), format: Number(item.format_type ?? 1) }))],
    embeds
  };
}

export function isEmptyParts(parts: RichParts): boolean {
  return parts.content === "" && parts.attachments.length === 0 && parts.stickers.length === 0 && parts.embeds.length === 0;
}
