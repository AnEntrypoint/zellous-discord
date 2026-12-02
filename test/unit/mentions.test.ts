import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nip19, type Event } from "nostr-tools";
import { MemberDirectory, mentionTagsOf, resolveMentions, type DirectoryMember } from "../../src/live/mentions.js";
import { parseMentionMap } from "../../src/live/render.js";
import { MessageLinks } from "../../src/live/links.js";
import { ZellousWriter } from "../../src/live/zellous-writer.js";
import { discordMessagePubkey } from "../../src/live/source.js";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import type { Config } from "../../src/config.js";
import type { MessageRecord } from "../../src/types.js";
import type { WirePool } from "../../src/wireweave-types.js";

const key = (digit: string) => digit.repeat(64);
const member = (id: string, pubkey: string, ...names: string[]): DirectoryMember => ({ id, names, pubkey });
const long = member("100000000000000001", key("1"), "long");
const longDong = member("100000000000000002", key("2"), "long dong", "longd");
const three = member("100000000000000003", key("3"), "hookah smoking catterpillar");
const twinA = member("100000000000000004", key("4"), "Sam");
const twinB = member("100000000000000005", key("5"), "sam");
const members = [long, longDong, three, twinA, twinB];
const plain = { tags: [], reply: false, author: key("f") };
const tag = (pubkey: string, name: string) => ({ pubkey, name });

test("names with spaces match longest first and stop at punctuation", () => {
  assert.deepEqual(resolveMentions("@long dong, @LONG and (@hookah smoking catterpillar)!", plain, members), { content: "<@" + longDong.id + ">, <@" + long.id + "> and (<@" + three.id + ">)!", users: [longDong.id, long.id, three.id] });
  assert.equal(resolveMentions("@longd.", plain, members).content, "<@" + longDong.id + ">.");
});

test("unknown names, longer words, e-mail addresses, code, links, everyone and ambiguous names stay plain", () => {
  const text = "@nobody @longer me@long.example `@long` https://x.example/@long @everyone @here @long.js @Sam";
  assert.deepEqual(resolveMentions(text, plain, [...members, member("100000000000000009", key("9"), "everyone")]), { content: text, users: [] });
});

test("a mention tag settles an ambiguous name, resolves npub references and pings when the text lacks the name", () => {
  assert.deepEqual(resolveMentions("hi @Sam", { ...plain, tags: [tag(key("5"), "Sam")] }, members).users, [twinB.id]);
  assert.equal(resolveMentions("see nostr:" + nip19.npubEncode(key("3")), plain, members).content, "see <@" + three.id + ">");
  assert.deepEqual(resolveMentions("hello", { ...plain, tags: [tag(key("2"), "long dong"), tag(key("e"), "nobody")] }, members), { content: "hello <@" + longDong.id + ">", users: [longDong.id] });
  assert.deepEqual(resolveMentions("hello", { ...plain, reply: true, tags: [tag(key("2"), "long dong")] }, members), { content: "hello", users: [] });
});

test("a tag naming a Zellous person never pings the Discord member who shares that name, and a tag on the bridge key falls back to the name", () => {
  assert.deepEqual(resolveMentions("hi @long dong", { ...plain, tags: [tag(key("e"), "long dong")] }, members), { content: "hi @long dong", users: [] });
  assert.deepEqual(resolveMentions("hi @long dong", { ...plain, tags: [tag(key("e"), "long dong")], bridgePubkeys: [key("e")] }, members).users, [longDong.id]);
});

test("only marked p tags are mentions", () => {
  assert.deepEqual(mentionTagsOf([["p", key("1")], ["p", key("2"), "", "mention", "long dong"], ["p", "zz", "", "mention", "x"], ["p", key("3"), "", "mention"]]), [tag(key("2"), "long dong")]);
});

test("configured aliases and linked Zellous accounts ping the mapped Discord user", () => {
  const map = parseMentionMap("boss=" + long.id + "," + key("a") + "=" + three.id);
  assert.deepEqual(resolveMentions("@boss", plain, members, map).users, [long.id]);
  assert.deepEqual(resolveMentions("yo", { ...plain, tags: [tag(key("a"), "Boss")] }, members, map).users, [three.id]);
  assert.throws(() => parseMentionMap("ann=nope"));
});

test("a typed raw id never pings and pings are capped", () => {
  assert.deepEqual(resolveMentions("<@100000000000000001>", plain, members).users, []);
  const many = Array.from({ length: 30 }, (_, index) => member("2000000000000000" + String(10 + index), String(10 + index).repeat(32), "m" + String(index) + "x"));
  assert.equal(resolveMentions(many.map((entry) => "@" + entry.names[0]).join(" "), plain, many).users.length, 20);
});

test("the member directory pages through the guild, caches and survives a failure", async () => {
  let clock = 1000000;
  let calls = 0;
  let fail = false;
  const directory = new MemberDirectory("g", async (after) => {
    calls += 1;
    if (fail) throw new Error("403");
    if (after !== "0") return [{ user: { id: "300000000000009999", username: "last" } }];
    return Array.from({ length: 1000 }, (_, index) => ({ nick: index === 0 ? "Nick Name" : null, user: { id: String(300000000000000000n + BigInt(index + 1)), username: "u" + String(index) } }));
  }, (id) => id, () => undefined, () => clock);
  const first = await directory.list();
  assert.equal(first.length, 1001);
  assert.deepEqual(first[0].names, ["Nick Name", "u0"]);
  await directory.list();
  assert.equal(calls, 2);
  fail = true;
  clock += 600000;
  assert.equal((await directory.list()).length, 1001);
  assert.equal(directory.failures, 1);
});

test("a Discord mention reaches Zellous as a p tag for the mentioned user's bridged identity, never for the author", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zdb-mention-"));
  try {
    const published: Event[] = [];
    const listeners = new Set<(status: { detail?: unknown }) => void>();
    const pool = { publish: (event: Event) => { published.push(event); queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: event.id, state: "sent" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); }, subscribe: () => null } as unknown as WirePool;
    const config = { bridgeStateDir: dir, mentionMap: parseMentionMap(key("a") + "=" + longDong.id) } as Config;
    const writer = new ZellousWriter(config, "server", pool, new BridgeEchoStore(dir), new MessageLinks(null), { info: () => undefined, warn: () => undefined } as never);
    const message: MessageRecord = { messageId: "m", discordId: "1000000000000000001", zellousEventId: null, roomId: "room-805320534370943016", author: { source: "discord", sourceUserId: "400000000000000001", bridgePubkey: key("b"), displayName: "Ann", avatarUrl: null }, content: "hi @long dong", createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [longDong.id], mentionRefs: [{ userId: longDong.id, name: "long dong", avatarUrl: null }], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 };
    await writer.message(message, false);
    const chat = published.find((event) => event.kind === 42)!;
    assert.deepEqual(chat.tags.filter((entry) => entry[0] === "p"), [["p", discordMessagePubkey(config, longDong.id), "", "mention", "long dong"], ["p", key("a"), "", "mention", "long dong"]]);
    assert.ok(published.some((event) => event.kind === 0 && event.pubkey === discordMessagePubkey(config, longDong.id) && event.content.includes("long dong")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
