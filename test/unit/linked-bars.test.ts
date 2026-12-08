import test from "node:test";
import assert from "node:assert/strict";
import { getPublicKey } from "nostr-tools";
import { LinkedBars, type DiscordAnswer } from "../../src/live/linked-bars.js";
import { TextModeration } from "../../src/live/text-moderation.js";
import { VoiceModeration } from "../../src/voice/moderation.js";
import { BASE_INTENTS, PRIVILEGED_INTENTS } from "../../src/adapters/discord.js";
import { GatewayIntentBits } from "discord.js";

const owner = "0".repeat(63) + "1";
const serverId = owner + ":s";
const key = getPublicKey(new Uint8Array(32).fill(7));
const other = "e".repeat(64);
const userId = "111111111111111111";

function discord() {
  const state = { now: 1000000, member: { status: 200, body: {} as Record<string, unknown> }, ban: 404, down: false, paths: [] as string[] };
  const get = async (path: string): Promise<DiscordAnswer> => {
    state.paths.push(path);
    if (state.down) throw new Error("offline");
    if (path.includes("/members/")) return { status: state.member.status, body: state.member.body };
    return { status: state.ban, body: null };
  };
  const bars = new LinkedBars({ guildId: "g", accounts: new Map([[key, [userId]]]), get, now: () => state.now });
  return { state, bars };
}

test("an account linked after the start is read, and an unlinked one is forgotten", async () => {
  const accounts = new Map<string, string[]>();
  const bars = new LinkedBars({ guildId: "g", accounts, get: async () => ({ status: 200, body: {} }) });
  assert.equal(bars.view().accounts, 0);
  accounts.set(key, [userId]);
  await bars.refresh();
  assert.equal(bars.bar(key), "banned");
  accounts.delete(key);
  bars.sync();
  assert.equal(bars.view().accounts, 0);
});

test("a timed out linked account is refused until the timeout ends, and nobody else is", async () => {
  const { state, bars } = discord();
  state.member.body = { communication_disabled_until: new Date(state.now + 60000).toISOString() };
  await bars.refresh();
  assert.equal(bars.bar(key), "timed-out");
  assert.equal(bars.bar(other), null);
  state.now += 61000;
  assert.equal(bars.bar(key), null, "an ended timeout still refuses");
});

test("a ban is read, survives a failed read and is lifted only by an answer", async () => {
  const { state, bars } = discord();
  state.ban = 200;
  await bars.refresh();
  assert.equal(bars.bar(key), "banned");
  state.down = true;
  await bars.refresh();
  assert.equal(bars.bar(key), "banned", "a failed read lifted a known ban");
  state.down = false;
  state.ban = 500;
  await bars.refresh();
  assert.equal(bars.bar(key), "banned");
  state.ban = 404;
  await bars.refresh();
  assert.equal(bars.bar(key), null);
  bars.banEvent(userId, true);
  assert.equal(bars.bar(key), "banned");
});

test("without Ban Members timeouts still apply and health says what is missing", async () => {
  const { state, bars } = discord();
  state.ban = 403;
  state.member.body = { communication_disabled_until: new Date(state.now + 60000).toISOString() };
  await bars.refresh();
  assert.equal(bars.bar(key), "timed-out");
  assert.deepEqual(bars.features(), ["linked-bans-need-ban-members"]);
  assert.equal(bars.view().banReads, "forbidden");
});

test("a state never read refuses nothing and is a degraded feature", async () => {
  const { state, bars } = discord();
  state.down = true;
  await bars.refresh();
  assert.equal(bars.bar(key), null);
  assert.deepEqual(bars.features(), ["linked-bans-unread"]);
});

test("with no linked account nothing degrades and only the ban permission is probed", async () => {
  const paths: string[] = [];
  const bars = new LinkedBars({ guildId: "g", accounts: new Map(), get: async (path) => { paths.push(path); return { status: 403, body: null }; } });
  await bars.refresh();
  assert.deepEqual(paths, ["/guilds/g/bans?limit=1"]);
  assert.deepEqual(bars.features(), []);
  assert.equal(bars.view().banReads, "forbidden");
});

test("a linked ban stops messages, reactions, forum posts, typing and voice into Discord", async () => {
  const { state, bars } = discord();
  state.ban = 200;
  bars.start();
  const blocked: string[] = [];
  const gate = new TextModeration({ serverId, subscribe: (_id, _filters, _event, eose) => { setTimeout(() => { eose("one"); eose("two"); }, 5); }, unsubscribe: () => undefined, connected: () => 2, quorum: 2, mayModerate: () => false, staff: () => [], rolesKnown: () => true, blocked: (_pubkey, route, reason) => blocked.push(route + ":" + reason), linked: bars });
  for (const route of ["message", "reaction", "forum-post"]) assert.equal(await gate.barred(key, route), "banned");
  assert.equal(gate.clear(key), false, "typing");
  assert.equal(await gate.voiceBar(key, "General"), "banned");
  assert.equal(await gate.barred(other, "message"), null);
  assert.deepEqual(blocked, ["message:banned", "reaction:banned", "forum-post:banned"]);
  assert.equal(bars.withheld, 3);
  gate.close();
  bars.close();
});

test("the voice gate stops a linked account's audio into Discord and leaves what it hears and its Zellous connection alone", () => {
  const rules = new VoiceModeration(serverId, () => false);
  rules.linkedBar = (pubkey) => (pubkey === key ? "timed-out" : null);
  assert.equal(rules.speakerBlock(key, "General"), "timed-out");
  assert.equal(rules.speakerBlock(other, "General"), null);
  assert.equal(rules.listenerBlock(key, "General"), null);
  assert.equal(rules.removedFrom(key, "General"), null);
  assert.equal(rules.serverBar(key), null);
});

test("ban events need only a non privileged intent", () => {
  assert.ok(BASE_INTENTS.includes(GatewayIntentBits.GuildModeration));
  assert.ok(!PRIVILEGED_INTENTS.includes(GatewayIntentBits.GuildModeration));
});
