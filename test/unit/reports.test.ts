import test from "node:test";
import assert from "node:assert/strict";
import type { Event } from "nostr-tools";
import { MANAGE_MESSAGES_BIT, plainReason, REPORTS_COMMAND, ReportsCommand, reportsText, type ReportInteraction } from "../../src/reports/command.js";
import { ReportReader, type ReportItem } from "../../src/reports/queue.js";
import { registerSbCommands } from "../../src/soundboard/register.js";

const serverId = "0".repeat(63) + "1:s";
const reporter = "a".repeat(64);
const staff = "b".repeat(64);
const stranger = "c".repeat(64);
const message = "d".repeat(64);
const nowS = Math.floor(Date.now() / 1000);

const report = (by: string, target: string, reason: string): Event => ({ id: by.slice(0, 32) + target.slice(0, 32), sig: "", kind: 1984, pubkey: by, created_at: nowS - 100, content: "the reported words", tags: [["s", serverId], ["e", target, reason]] });
const resolution = (by: string, target: string): Event => ({ id: "r" + by.slice(0, 60), sig: "", kind: 30078, pubkey: by, created_at: nowS, content: JSON.stringify({ action: "dismissed", upTo: nowS }), tags: [["d", "zellous-report:" + serverId + ":" + target], ["s", serverId], ["t", "zellous-report"]] });

function reader(events: Event[], options: { answers?: number; known?: boolean } = {}) {
  return new ReportReader({
    serverId, quorum: 2, waitMs: 200, rulesKnown: () => options.known ?? true, mayResolve: (pubkey) => pubkey === staff, isFlagger: () => false, unsubscribe: () => undefined,
    subscribe: (_id, _filters, onEvent, onEose) => { setTimeout(() => { events.forEach(onEvent); for (let index = 0; index < (options.answers ?? 2); index += 1) onEose("relay" + index); }, 5); }
  });
}

function interaction(options: { allowed?: boolean; guild?: string; user?: string } = {}) {
  const said: Array<{ content: string; flags?: number; deferred?: number }> = [];
  let deferred: number | undefined;
  const it: ReportInteraction = {
    commandName: "reports", guildId: options.guild ?? "g", user: { id: options.user ?? "u" },
    memberPermissions: { has: (bit) => bit === MANAGE_MESSAGES_BIT && (options.allowed ?? true) },
    isChatInputCommand: () => true,
    reply: async (body) => { said.push(body); },
    deferReply: async (body) => { deferred = body.flags; },
    editReply: async (body) => { said.push({ content: body.content, deferred }); }
  };
  return { it, said };
}

test("a resolution counts only from a key that may resolve", async () => {
  const open = await reader([report(reporter, message, "spam"), resolution(stranger, message)]).read();
  assert.ok(open.ok && open.items.length === 1);
  const closed = await reader([report(reporter, message, "spam"), resolution(staff, message)]).read();
  assert.ok(closed.ok && closed.items.length === 0);
});

test("too few answering relays or unread rules give no list instead of an empty one", async () => {
  assert.deepEqual(await reader([], { answers: 1 }).read(), { ok: false });
  assert.deepEqual(await reader([report(reporter, message, "spam")], { known: false }).read(), { ok: false });
  const { it, said } = interaction();
  await new ReportsCommand({ guildId: "g", read: async () => ({ ok: false }), copyOf: () => null }).handle(it);
  assert.match(said[0].content, /could not be read/);
  assert.doesNotMatch(said[0].content, /No open reports/);
});

test("only a person with Manage Messages in the bridged guild is answered, and nothing is read for others", async () => {
  let reads = 0;
  const command = new ReportsCommand({ guildId: "g", read: async () => { reads += 1; return { ok: true, items: [] }; }, copyOf: () => null });
  for (const options of [{ allowed: false }, { guild: "elsewhere" }]) {
    const { it, said } = interaction(options);
    await command.handle(it);
    assert.match(said[0].content, /Manage Messages/);
    assert.equal(said[0].flags, 64);
  }
  assert.equal(reads, 0);
  assert.equal(command.refused, 2);
});

test("the answer is private, and one person reads at most every ten seconds", async () => {
  let reads = 0;
  const clock = { now: 1000000 };
  const command = new ReportsCommand({ guildId: "g", read: async () => { reads += 1; return { ok: true, items: [] }; }, copyOf: () => null, now: () => clock.now });
  const first = interaction();
  await command.handle(first.it);
  assert.equal(first.said[0].deferred, 64);
  const second = interaction();
  await command.handle(second.it);
  assert.match(second.said[0].content, /Wait a few seconds/);
  clock.now += 10001;
  await command.handle(interaction().it);
  assert.equal(reads, 2);
});

test("the list names no reporter, quotes nothing, links only a carried copy and cleans reasons", () => {
  const items: ReportItem[] = [
    { target: message, eventId: message, pubkey: "", at: nowS - 7200, flagged: true, reports: [{ by: reporter, reason: "spam", at: nowS, flag: true }, { by: stranger, reason: "@everyone **x**", at: nowS, flag: false }] },
    { target: stranger, eventId: "", pubkey: stranger, at: nowS - 60, flagged: false, reports: [{ by: reporter, reason: "other", at: nowS, flag: false }] }
  ];
  const text = reportsText(items, (id) => (id === message ? "https://discord.com/channels/g/c/m" : null), nowS * 1000);
  assert.match(text, /message https:\/\/discord\.com\/channels\/g\/c\/m: spam, everyone x, 2 reports, 2 h old, flagged by a bridge/);
  assert.match(text, /a person in Zellous \(cccccccc\)/);
  assert.ok(!text.includes(reporter.slice(0, 8)) && !text.includes("the reported words") && !text.includes("@"));
  assert.match(reportsText(items, () => null, nowS * 1000), /a message in Zellous \(dddddddd\)/);
  assert.equal(plainReason("<@123> [a](b)"), "123 ab");
  const many = Array.from({ length: 14 }, () => items[1]);
  assert.match(reportsText(many, () => null, nowS * 1000), /and 4 more/);
});

test("/reports is registered for Manage Messages with or without the sound commands", async () => {
  const posted: Array<{ name?: string; default_member_permissions?: string }> = [];
  await registerSbCommands("t", "g", (async (_token: string, method: string, _path: string, body?: { name?: string }) => { if (method === "POST") posted.push(body!); return { id: "123456789012345678" }; }) as never, [REPORTS_COMMAND]);
  assert.deepEqual(posted.map((body) => [body.name, body.default_member_permissions]), [["reports", "8192"]]);
});
