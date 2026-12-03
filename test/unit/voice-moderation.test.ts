import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Bans } from "wireweave/bans";
import { policy } from "wireweave";
import { KICK_HOLD_S, MODERATION_WAIT_MS, moderationFilters, VoiceModeration } from "../../src/voice/moderation.js";
import { ModerationGate } from "../../src/voice/moderation-gate.js";
import { moderationLimits } from "../../src/voice/moderation-limits.js";
import { zellousPath } from "../../src/voice/activity.js";

const owner = "0".repeat(63) + "1";
const admin = "a".repeat(64);
const admin2 = "b".repeat(64);
const mod = "c".repeat(64);
const member = "d".repeat(64);
const other = "e".repeat(64);
const serverId = owner + ":s";
const clientBans = new Bans({ relayPool: {} }) as unknown as { policy: { ingest(serverId: string, event: unknown): boolean }; _mayModerate(serverId: string, author: string, target: string, action: string): boolean };
clientBans.policy.ingest(serverId, { id: "f".repeat(64), kind: 30078, pubkey: owner, created_at: 1, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [admin, admin2], mods: [mod] }) });
const may = (author: string, target: string, action: string): boolean => clientBans._mayModerate(serverId, author, target, action);

const event = (ns: string, author: string, target: string, at: number, body: Record<string, unknown> = {}) => ({ kind: 30078, pubkey: author, created_at: at, tags: [["d", ns === "kick" ? "zellous-kick:" + target : "zellous-" + ns + ":" + serverId + ":" + target], ["s", serverId]], content: JSON.stringify(body) });

function rules(nowS: number = 1000) {
  const clock = { at: nowS * 1000 };
  const state = new VoiceModeration(serverId, may, () => clock.at);
  state.presence(member, "join", nowS - 100);
  return { state, clock };
}

test("only the signers the client accepts can mute: owner, admin and moderator yes; stranger and the target no", () => {
  for (const [author, expected] of [[owner, "server-muted"], [admin, "server-muted"], [mod, "server-muted"], [other, null], [member, null]] as const) {
    const { state } = rules();
    state.ingest(event("vmod", author, member, 950, { mute: true }));
    assert.equal(state.speakerBlock(member, "av"), expected, author.slice(0, 2));
  }
  const { state } = rules();
  state.ingest(event("vmod", admin, admin2, 950, { mute: true }));
  state.ingest(event("vmod", admin, owner, 950, { mute: true }));
  assert.equal(state.speakerBlock(admin2, "av"), null);
  assert.equal(state.speakerBlock(owner, "av"), null);
  state.ingest(event("vmod", owner, admin2, 951, { mute: true }));
  assert.equal(state.speakerBlock(admin2, "av"), "server-muted");
  const limited = rules().state;
  limited.ingest(event("vmod", mod, admin2, 950, { mute: true }));
  limited.ingest(event("ban", mod, member, 950));
  assert.deepEqual([limited.speakerBlock(admin2, "av"), limited.speakerBlock(member, "av")], [null, null]);
  limited.ingest(event("timeout", mod, member, 951, { expiry: 2000 }));
  assert.equal(limited.speakerBlock(member, "av"), "timed-out");
});

test("mute and deafen are separate, the newest authorised word wins and a later forged unmute changes nothing", () => {
  const { state } = rules();
  state.ingest(event("vmod", owner, member, 950, { mute: true }));
  state.ingest(event("vmod", other, member, 990, { mute: false }));
  assert.equal(state.speakerBlock(member, "av"), "server-muted");
  assert.equal(state.listenerBlock(member, "av"), null);
  state.ingest(event("vmod", admin, member, 960, { deaf: true }));
  assert.deepEqual([state.speakerBlock(member, "av"), state.listenerBlock(member, "av")], [null, "server-deafened"]);
});

test("a disconnect or a move holds until the person leaves or joins again, even after a later mute change", () => {
  const { state, clock } = rules();
  state.ingest(event("kick", admin, member, 999));
  assert.equal(state.speakerBlock(member, "av"), "disconnected");
  clock.at += 3600000;
  state.presence(member, "heartbeat", 4600);
  assert.equal(state.listenerBlock(member, "av"), "disconnected");
  state.presence(member, "join", 4601);
  assert.equal(state.speakerBlock(member, "av"), null);
  state.ingest(event("vmod", owner, member, 4610, { moveTo: "elsewhere", moveAt: 4610 }));
  state.ingest(event("vmod", owner, member, 4611, { mute: false }));
  assert.equal(state.speakerBlock(member, "av"), "moved");
  state.presence(member, "leave", 4620);
  state.presence(member, "join", 4700);
  assert.equal(state.speakerBlock(member, "av"), null);
});

test("a move into this room and a disconnect from before they joined do nothing", () => {
  const { state } = rules();
  state.ingest(event("kick", owner, member, 100));
  state.ingest(event("vmod", owner, member, 950, { moveTo: "av", moveAt: 950 }));
  assert.equal(state.speakerBlock(member, "av"), null);
  const unseen = new VoiceModeration(serverId, may, () => 1000000);
  unseen.ingest(event("kick", owner, other, 1000 - KICK_HOLD_S - 1));
  assert.equal(unseen.speakerBlock(other, "av"), null);
});

test("ban, unban and timeout follow the client", () => {
  const { state, clock } = rules();
  state.ingest(event("ban", owner, member, 900));
  assert.equal(state.speakerBlock(member, "av"), "banned");
  state.ingest(event("unban", admin, member, 901));
  assert.equal(state.speakerBlock(member, "av"), null);
  state.ingest(event("timeout", owner, member, 902, { expiry: 1100 }));
  assert.equal(state.listenerBlock(member, "av"), "timed-out");
  clock.at = 1101000;
  assert.equal(state.listenerBlock(member, "av"), null);
});

test("events for another server are ignored and the relay is asked only for authorised signers", () => {
  const { state } = rules();
  const foreign = event("vmod", owner, member, 950, { mute: true });
  assert.equal(state.ingest({ ...foreign, tags: [["d", "zellous-vmod:" + owner + ":other:" + member]] }), false);
  assert.equal(state.ingest({ ...event("kick", other, member, 950), tags: [["d", "zellous-kick:" + member]] }), false);
  const [filter] = moderationFilters(serverId, [owner, admin], [member]);
  assert.deepEqual(filter.authors, [owner, admin].sort());
  assert.equal((filter["#d"] ?? []).length, 5);
});

function gate() {
  const clock = { at: 1000000 };
  const subscriptions: Array<{ onEvent: (e: never) => void; done: () => void }> = [];
  let done = () => undefined as void;
  const made = new ModerationGate({ serverId, self: other, mayModerate: may, staff: () => [admin], now: () => clock.at, report: () => undefined, pool: { subscribe: (_id, _filters, onEvent) => { subscriptions.push({ onEvent: onEvent as never, done }); }, unsubscribe: () => undefined, eoseFromAll: (finish) => { done = finish; return () => finish(); } } });
  return { made, clock, subscriptions, answer: () => done() };
}

test("a newcomer is held until the relays answer, and released after the wait when they do not", () => {
  const first = gate();
  first.made.enter("av");
  assert.equal(first.made.speakerBlock(member), "checking");
  first.answer();
  assert.equal(first.made.speakerBlock(member), null);
  assert.equal(first.made.speakerBlock(admin2), "checking");
  first.clock.at += MODERATION_WAIT_MS;
  assert.equal(first.made.speakerBlock(admin2), null);
});

test("a deafened listener gets no packets from the bridge, a muted source is not relayed, video is untouched", async () => {
  const setup = gate();
  setup.made.enter("av");
  const sent: string[] = [];
  const sender = (label: string) => ({ sendRtp: async () => { sent.push(label); } });
  const own = { kind: "audio", sender: sender("own-to-member") };
  const relay = { kind: "audio", sender: sender("admin2-to-member") };
  const video = { kind: "video", sender: sender("video") };
  const voice = { peers: new Map([[member, { pc: { getTransceivers: () => [own, relay, video] }, relays: new Map([[admin2, { tx: relay }]]) }], [admin2, { pc: { getTransceivers: () => [] } }]]) };
  setup.made.watch([member, admin2]);
  setup.answer();
  setup.made.rules.presence(member, "join", 990);
  setup.made.rules.presence(admin2, "join", 990);
  setup.made.gateSenders(voice);
  const push = async () => { sent.length = 0; for (const item of [own, relay, video]) await item.sender.sendRtp(); return sent.slice(); };
  assert.deepEqual(await push(), ["own-to-member", "admin2-to-member", "video"]);
  setup.made.rules.ingest(event("vmod", owner, admin2, 995, { mute: true }));
  assert.deepEqual(await push(), ["own-to-member", "video"]);
  setup.made.rules.ingest(event("vmod", owner, member, 996, { deaf: true }));
  assert.deepEqual(await push(), ["video"]);
  assert.equal(setup.made.view().suppressedToZellous, 3);
});

test("a deafened person who is carrying the room for others as hub still receives the bridge, so nobody else goes silent", async () => {
  const setup = gate();
  setup.made.enter("av");
  let sent = 0;
  const own = { kind: "audio", sender: { sendRtp: async () => { sent += 1; } } };
  const voice = { sfu: { hub: member }, peers: new Map([[member, { pc: { getTransceivers: () => [own] } }]]) };
  setup.made.watch([member]);
  setup.answer();
  setup.made.rules.presence(member, "join", 990);
  setup.made.rules.ingest(event("vmod", owner, member, 996, { deaf: true }));
  setup.made.gateSenders(voice);
  await own.sender.sendRtp();
  assert.equal(sent, 1);
  setup.made.gateSenders({ ...voice, sfu: { hub: other } });
  await own.sender.sendRtp();
  assert.equal(sent, 1);
});

test("an action aimed at a Discord guest is listed as unsupported and the bridge never calls Discord moderation", () => {
  const setup = gate();
  setup.made.enter("av");
  setup.made.setGuests([{ id: "123456789012345678", targets: ["guest:123456789012345678", member] }]);
  setup.made.rules.ingest(event("vmod", owner, member, 995, { mute: true, deaf: true }));
  setup.made.rules.ingest(event("kick", owner, "guest:123456789012345678", 996));
  const view = setup.made.view();
  assert.deepEqual(view.blockedSpeakers.filter((item) => item.pubkey === member), []);
  assert.deepEqual(view.aimedAtGuests.map((item) => item.actions), [["disconnect"], ["server-mute", "server-deafen"]]);
  const limits = moderationLimits(true, view) as { discordGuests: Record<string, unknown> };
  assert.deepEqual([limits.discordGuests.serverMute, limits.discordGuests.serverDeafen, limits.discordGuests.disconnect, limits.discordGuests.move], ["unsupported", "unsupported", "unsupported", "unsupported"]);
  const files: string[] = [];
  const walk = (dir: string): void => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (path.endsWith(".ts")) files.push(path); } };
  walk("src");
  const calls = /\.setMute\(|\.setDeaf\(|\.setChannel\(|\.voice\.disconnect\(|moveMember|"PATCH",\s*"\/guilds\/[^"]*"\s*\+\s*[^,]*"\/(members|voice-states)/;
  assert.deepEqual(files.filter((path) => calls.test(readFileSync(path, "utf8"))), []);
});

test("health names a moderated speaker instead of a dead path", () => {
  const samples = [{ at: 1000, discordPackets: 0, discordFrames: 0, zellousPackets: 5, zellousFrames: 5 }, { at: 20000, discordPackets: 0, discordFrames: 0, zellousPackets: 5, zellousFrames: 5 }];
  assert.equal(zellousPath(1, 1, samples, 20000), "ZELLOUS_NO_PACKETS");
  assert.equal(zellousPath(1, 1, samples, 20000, 1), "ZELLOUS_SPEAKER_MODERATED");
});

test("an unscoped moderation event counts only from the owner and never for a disconnect", () => {
  const bare = (ns: string, author: string) => ({ ...event(ns, author, member, 950, { mute: true }), tags: [event(ns, author, member, 950).tags[0]] });
  const byAdmin = rules().state;
  byAdmin.ingest(bare("vmod", admin));
  assert.equal(byAdmin.speakerBlock(member, "av"), null);
  const byOwner = rules().state;
  byOwner.ingest(bare("vmod", owner));
  assert.equal(byOwner.speakerBlock(member, "av"), "server-muted");
  const kick = rules(1000).state;
  kick.ingest(bare("kick", owner));
  assert.equal(kick.speakerBlock(member, "av"), null);
});

test("a server kick removes a Zellous session that joined before it and not one that joined after", () => {
  const kickedOwner = "9".repeat(64);
  const kickedServer = kickedOwner + ":s";
  const store = new policy.PolicyStore({ relayPool: {} });
  store.ingest(kickedServer, { id: "1".repeat(64), kind: 30078, pubkey: kickedOwner, created_at: 500, tags: [["d", "zellous-srvkick:" + kickedServer + ":" + member], ["s", kickedServer]], content: JSON.stringify({ action: "srvkick", pubkey: member }) });
  const state = new VoiceModeration(kickedServer, () => false, () => 1000000);
  state.serverKicked = (target, joinedAt) => store.decide(kickedServer, target, "voice-join", { joinedAt }).reason === "kicked";
  state.presence(member, "join", 400);
  assert.equal(state.removedFrom(member, "room"), "disconnected");
  assert.equal(state.speakerBlock(member, "room"), "disconnected");
  state.presence(member, "join", 600);
  assert.equal(state.removedFrom(member, "room"), null);
  state.presence(other, "join", 400);
  assert.equal(state.removedFrom(other, "room"), null);
});
