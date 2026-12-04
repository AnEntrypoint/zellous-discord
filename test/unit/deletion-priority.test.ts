import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "nostr-tools";
import { PublishGate } from "../../src/publish-gate.js";
import { MessageLinks } from "../../src/live/links.js";
import { ZellousWriter } from "../../src/live/zellous-writer.js";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import type { Config } from "../../src/config.js";
import type { MessageRecord } from "../../src/types.js";
import type { WirePool } from "../../src/wireweave-types.js";
import { tempDir } from "../tmp.js";

const author = "ab".repeat(32);
let serial = 0;
const event = (kind: number, targets: string[] = [], pubkey = author): Event => ({ id: "id" + String(serial += 1), pubkey, sig: "", kind, created_at: 0, tags: targets.map((target) => ["e", target]), content: "" });

function gate(options: { burst?: number; perMinute?: number; maxQueue?: number } = {}) {
  let clock = 1_000_000;
  const sent: Array<{ event: Event; at: number }> = [];
  const instance = new PublishGate({ burst: 30, perMinute: 84, maxQueue: 1000, ...options, now: () => clock });
  const submit = (item: Event) => instance.submit(item, (out) => { sent.push({ event: out, at: clock }); });
  const advance = (seconds: number) => { for (let left = 0; left < seconds; left += 1) { clock += 1000; instance.drain(); } };
  return { instance, sent, submit, advance, now: () => clock };
}

test("with 500 messages queued a purge leaves within 30 seconds and purged unsent messages are never sent", () => {
  const h = gate();
  const messages = Array.from({ length: 530 }, () => event(42));
  messages.forEach(h.submit);
  assert.equal(h.sent.length, 30);
  const purged = [...messages.slice(0, 100), ...messages.slice(200, 300)];
  const deletions = Array.from({ length: 10 }, (_, index) => event(5, purged.slice(index * 20, index * 20 + 20).map((item) => item.id)));
  const asked = h.now();
  deletions.forEach(h.submit);
  h.advance(30);
  for (const deletion of deletions) {
    const out = h.sent.find((item) => item.event === deletion);
    assert.ok(out && out.at - asked <= 30_000, "a deletion waited behind the queue");
  }
  h.advance(600);
  const unsent = new Set(purged.slice(30).map((item) => item.id));
  assert.equal(h.sent.filter((item) => unsent.has(item.event.id)).length, 0);
  assert.equal(h.instance.stats().cancelled, unsent.size);
});

test("deletions take at most half of the budget while messages wait", () => {
  const h = gate({ burst: 1, perMinute: 60 });
  Array.from({ length: 40 }, () => event(42)).forEach(h.submit);
  Array.from({ length: 40 }, () => event(5, ["elsewhere"])).forEach(h.submit);
  const before = h.sent.length;
  h.advance(20);
  const window = h.sent.slice(before);
  assert.equal(window.length, 20);
  assert.equal(window.filter((item) => item.event.kind === 5).length, 10);
});

test("a queued deletion neither expires nor is pushed out by a full queue", () => {
  const h = gate({ burst: 1, perMinute: 1, maxQueue: 5 });
  h.submit(event(42));
  const deletion = event(5, ["old"]);
  h.submit(deletion);
  Array.from({ length: 20 }, () => event(42)).forEach(h.submit);
  assert.equal(h.instance.stats().deletionDepth, 1);
  h.advance(660);
  assert.ok(h.sent.some((item) => item.event === deletion));
});

test("only the signer's own deletion cancels a queued event, and a later resend stays cancelled", () => {
  const h = gate({ burst: 1, perMinute: 60 });
  h.submit(event(42));
  const target = event(42);
  const other = event(42);
  h.submit(target);
  h.submit(other);
  h.submit(event(5, [target.id]));
  h.submit(event(5, [other.id], "cd".repeat(32)));
  h.submit(target);
  h.advance(20);
  assert.equal(h.sent.filter((item) => item.event === target).length, 0);
  assert.equal(h.sent.filter((item) => item.event === other).length, 1);
});

test("a message deleted while it waits for a relay is dropped quietly, and an edit takes the old copy with it", async () => {
  const dir = tempDir("zdb-priority-");
  const published: Event[] = [];
  let answer = true;
  const listeners = new Set<(status: { detail?: unknown }) => void>();
  const pool = { publish: (item: Event) => { published.push(item); if (answer) queueMicrotask(() => { for (const listener of listeners) listener({ detail: { id: item.id, state: "sent" } }); }); }, addEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.add(listener); }, removeEventListener: (_name: string, listener: (status: { detail?: unknown }) => void) => { listeners.delete(listener); } } as unknown as WirePool;
  const links = new MessageLinks(join(dir, "message-links.json"));
  const writer = new ZellousWriter({ bridgeStateDir: dir, mentionMap: new Map<string, string>() } as Config, "server", pool, new BridgeEchoStore(dir), links, { info: () => undefined, warn: () => undefined } as never);
  const message = (id: string, content: string): MessageRecord => ({ messageId: "message-" + id, discordId: id, zellousEventId: null, roomId: "room-805320534370943016", author: { source: "discord", sourceUserId: "123456789012345678", bridgePubkey: null, displayName: "ann", avatarUrl: null }, content, createdAt: Date.now(), editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: false, contentVersion: 1 });
  try {
    await writer.message(message("1000000000000000001", "first"), false);
    const first = published.find((item) => item.kind === 42)!;
    answer = false;
    const edit = writer.message(message("1000000000000000001", "second"), true);
    await new Promise((resolve) => setImmediate(resolve));
    writer.discordDeleted("1000000000000000001");
    await edit;
    const gone = published.filter((item) => item.kind === 5).flatMap((item) => item.tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]));
    const second = published.filter((item) => item.kind === 42)[1];
    assert.ok(gone.includes(second.id) && gone.includes(first.id));
    assert.equal(links.byDiscord("1000000000000000001"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
