import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Event } from "nostr-tools";
import { applyMentions, chunkText, composeText, imetaAttachments, parseMentionMap, reactionForDiscord, reactionForZellous, renderTokens, withAttachmentUrls } from "../../src/live/render.js";
import { messageParts } from "../../src/live/discord-parts.js";
import { MessageLinks } from "../../src/live/links.js";
import { ZellousWriter } from "../../src/live/zellous-writer.js";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import type { Config } from "../../src/config.js";
import type { MessageRecord } from "../../src/types.js";
import type { WirePool } from "../../src/wireweave-types.js";

test("a message with only an attachment, sticker or embed still produces text and inline media", () => {
  const attachment = composeText(messageParts({ content: "", attachments: [{ url: "https://cdn.example/a.png", contentType: "image/png", size: 5 }] }));
  assert.equal(attachment.content, "https://cdn.example/a.png");
  assert.equal(attachment.media?.mime, "image/png");
  const sticker = composeText(messageParts({ content: "", sticker_items: [{ id: "123456789012345678", name: "wave", format_type: 1 }] }));
  assert.match(sticker.content, /^\[sticker: wave\] https:\/\/media\.discordapp\.net\/stickers\/123456789012345678\.png$/);
  const embed = composeText(messageParts({ content: "", embeds: [{ title: "Build", description: "passed" }] }));
  assert.equal(embed.content, "Build: passed");
  const linked = composeText(messageParts({ content: "see https://example.com/x", embeds: [{ url: "https://example.com/x", title: "X" }] }));
  assert.equal(linked.content, "see https://example.com/x");
});

test("Discord mention, channel, role, emoji, command and timestamp syntax reads as text", () => {
  const out = renderTokens("hi <@123456789012345678> in <#223456789012345678> <@&323456789012345678> <a:party:423456789012345678> </sb play:523456789012345678> at <t:1764662400:f>", { user: () => "Ann", channel: () => "general", role: () => "mods" });
  assert.equal(out, "hi @Ann in #general @mods :party: /sb play at 2025-12-02 08:00 UTC");
  assert.equal(renderTokens("<@123456789012345678>", { user: () => null, channel: () => null, role: () => null }), "@someone");
});

test("long text splits on a newline or word boundary and never exceeds the limit", () => {
  const text = Array.from({ length: 900 }, (_, index) => "word" + String(index)).join(" ");
  const chunks = chunkText(text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((chunk) => chunk.length <= 2000));
  assert.equal(chunks.join(" "), text);
  assert.equal(chunkText("x".repeat(4100)).join("").length, 4100);
  assert.deepEqual(chunkText("short"), ["short"]);
});

test("only an explicitly mapped alias pings", () => {
  const map = parseMentionMap("ann=123456789012345678");
  assert.deepEqual(applyMentions("hey @ann. and @bob @everyone", map), { content: "hey <@123456789012345678>. and @bob @everyone", users: ["123456789012345678"] });
  assert.throws(() => parseMentionMap("ann=nope"));
});

test("Zellous images reach Discord as links and reactions keep custom emoji identity both ways", () => {
  const media = imetaAttachments([["imeta", "url https://blob.example/p.jpg", "m image/jpeg"], ["imeta", "url javascript:alert(1)"]]);
  assert.equal(media.length, 1);
  assert.equal(withAttachmentUrls("", media), "https://blob.example/p.jpg");
  assert.equal(withAttachmentUrls("https://blob.example/p.jpg", media), "https://blob.example/p.jpg");
  const custom = reactionForZellous({ name: "party", id: "423456789012345678", animated: false })!;
  assert.equal(custom.content, ":party:");
  assert.equal(reactionForDiscord(custom.content, custom.tags, () => null), "party:423456789012345678");
  assert.equal(reactionForDiscord("+", [], () => null), "👍");
  assert.equal(reactionForDiscord("🎉", [], () => null), "🎉");
  assert.equal(reactionForDiscord("lol", [], () => null), null);
});

function rig(accept = true) {
  const dir = mkdtempSync(join(tmpdir(), "zdb-links-"));
  const published: Event[] = [];
  const listeners = new Set<(status: { detail?: unknown }) => void>();
  const pool = { publish: (event: Event) => { published.push(event); queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: event.id, state: accept ? "sent" : "failed" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); }, subscribe: () => null } as unknown as WirePool;
  const links = new MessageLinks(join(dir, "message-links.json"));
  const writer = new ZellousWriter({ bridgeStateDir: dir } as Config, "server", pool, new BridgeEchoStore(dir), links, { info: () => undefined, warn: () => undefined } as never);
  const message = (id: string, content: string, extra: Partial<MessageRecord> = {}): MessageRecord => ({ messageId: "message-" + id, discordId: id, zellousEventId: null, roomId: "room-805320534370943016", author: { source: "discord", sourceUserId: "123456789012345678", bridgePubkey: null, displayName: "Ann", avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1, ...extra });
  return { dir, published, links, writer, message, chat: () => published.filter((event) => event.kind === 42) };
}

test("a Discord reply threads onto the bridged parent, an edit replaces it once and a delete removes it", async () => {
  const { dir, published, links, writer, message, chat } = rig();
  try {
    await writer.message(message("1000000000000000001", "parent"), false);
    await writer.message(message("1000000000000000002", "child", { replyTo: "1000000000000000001" }), false);
    const parent = chat()[0];
    assert.equal(chat()[1].tags.find((tag) => tag[0] === "e" && tag[3] === "reply")?.[1], parent.id);
    await writer.message(message("1000000000000000003", "orphan", { replyTo: "999999999999999999", replyContext: { name: "Bo", text: "old words" } }), false);
    assert.equal(chat()[2].content, "↪ replying to Bo: old words\norphan");
    await writer.message(message("1000000000000000001", "parent fixed"), true);
    assert.equal(chat()[3].content, "parent fixed (edited)");
    assert.equal(chat()[3].created_at, parent.created_at);
    assert.ok(published.some((event) => event.kind === 5 && event.tags.some((tag) => tag[1] === parent.id)));
    await writer.message(message("1000000000000000001", "parent fixed"), true);
    assert.equal(chat().length, 4);
    writer.discordDeleted("1000000000000000001");
    assert.ok(published.some((event) => event.kind === 5 && event.tags.some((tag) => tag[1] === chat()[3].id)));
    assert.equal(links.byDiscord("1000000000000000001"), null);
    assert.equal(statSync(join(dir, "message-links.json")).mode & 0o777, 0o600);
    assert.ok(new MessageLinks(join(dir, "message-links.json")).byDiscord("1000000000000000002"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a Discord reaction targets the bridged event and its removal deletes that reaction", async () => {
  const { dir, published, writer, message, chat } = rig();
  try {
    await writer.message(message("1000000000000000001", "parent"), false);
    const base = { discordId: "1000000000000000001", channelId: "805320534370943016", userId: "223456789012345678", name: "Bo", avatarUrl: null, emoji: { name: "🎉", id: null, animated: false } };
    writer.reaction({ ...base, removed: false });
    const reaction = published.find((event) => event.kind === 7)!;
    assert.equal(reaction.tags.find((tag) => tag[0] === "e")?.[1], chat()[0].id);
    writer.reaction({ ...base, removed: true });
    assert.ok(published.some((event) => event.kind === 5 && event.tags.some((tag) => tag[1] === reaction.id)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a message no relay accepts is reported as a failure and leaves no link", async () => {
  const { dir, links, writer, message } = rig(false);
  try {
    await assert.rejects(writer.message(message("1000000000000000001", "lost"), false), /no relay accepted/);
    assert.equal(links.byDiscord("1000000000000000001"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
