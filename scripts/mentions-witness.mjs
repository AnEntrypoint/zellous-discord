import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SimplePool, verifyEvent } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();
const tagged = (event) => event.tags.filter((tag) => tag[0] === "p");

function judge(result) {
  const { zellous, discord, tagOnly, unmarked, target, pubkey } = result;
  assert.ok(zellous.content.includes("@" + target.name) && zellous.content.includes("@" + target.role) && zellous.content.includes("#" + target.channel), "mention, role or channel did not read as a name in Zellous");
  assert.ok(!/<[@#]/.test(zellous.content), "raw Discord mention syntax reached Zellous");
  assert.deepEqual(zellous.p, [["p", pubkey, "", "mention", target.name]], "the mention tag is not exactly the mentioned member's bridged identity and name");
  assert.equal(zellous.profileName, target.name, "the mentioned identity has no profile with the member's name");
  assert.ok(discord.content.includes("<@" + target.id + ">") && discord.content.includes("@nobody-" + result.label), "the @name did not become a real mention, or an unknown name changed");
  assert.deepEqual(discord.mentions, [target.id], "Discord did not ping exactly the mapped member");
  assert.ok(!discord.everyone && discord.roles === 0, "a Zellous message pinged everyone or a role");
  assert.deepEqual(tagOnly.mentions, [target.id], "a mention tag without an @name in the text did not ping");
  assert.deepEqual(unmarked.mentions, [], "a p tag without the mention marker, or a Zellous person with a member's name, pinged");
}

const good = { label: "l", target: { id: "1", name: "long dong", role: "mods", channel: "general" }, pubkey: "k", unmarked: { mentions: [] }, zellous: { content: "hi @long dong @mods #general", p: [["p", "k", "", "mention", "long dong"]], profileName: "long dong" }, discord: { content: "<@1> @nobody-l @everyone", mentions: ["1"], everyone: false, roles: 0 }, tagOnly: { mentions: ["1"] } };

if (process.argv.includes("--self-test")) {
  judge(good);
  for (const bad of [{ zellous: { ...good.zellous, content: "hi <@1> @mods #general" } }, { zellous: { ...good.zellous, p: [["p", "k"]] } }, { unmarked: { mentions: ["1"] } }, { discord: { ...good.discord, content: "@long dong @nobody-l" } }, { discord: { ...good.discord, everyone: true } }, { discord: { ...good.discord, mentions: ["1", "2"] } }, { tagOnly: { mentions: [] } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("MENTIONS_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot, discordMessagePubkey } = await import("../dist/live/source.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const root = channelRoot(resolveServerId(config, ownerHex(config)), CHANNEL);
const label = "zdbtest-" + randomBytes(4).toString("hex");
const key = generateSecretKey();
const pool = new SimplePool();
const startedAt = Math.floor(Date.now() / 1000) - 5;
const zellousIds = [];
const discordIds = new Set();

async function query(filter) {
  const events = await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 6000 }), sleep(9000).then(() => [])]);
  return events.filter((event) => verifyEvent(event));
}

async function until(name, probe, ms = 90000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) { console.log("MENTIONS_OK " + name); return value; }
    if (Date.now() > deadline) throw new Error("timed out waiting for " + name);
    await sleep(2500);
  }
}

async function publish(kind, tags, content) {
  const event = finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, key);
  await acquireRelayBudget(config, 1);
  const settled = await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, event)), sleep(10000).then(() => [])]);
  assert.ok(settled.some((entry) => entry.status === "fulfilled"), "no relay accepted a test event");
  if (kind === 42) zellousIds.push(event.id);
  return event;
}

const recent = async () => await rest("GET", "/channels/" + CHANNEL + "/messages?limit=50");

async function pickTarget() {
  const members = await rest("GET", "/guilds/" + config.discordGuildId + "/members?limit=1000");
  const me = await rest("GET", "/users/@me");
  const display = (member) => member.nick || member.user.global_name || member.user.username;
  const bots = members.filter((member) => member.user.bot && member.user.id !== me.id && / /.test(display(member)) && members.filter((other) => display(other).toLowerCase() === display(member).toLowerCase()).length === 1);
  assert.ok(bots.length > 0, "no bot member with a spaced name to mention; humans are never pinged by this witness");
  const roles = await rest("GET", "/guilds/" + config.discordGuildId + "/roles");
  const role = roles.find((item) => item.id !== config.discordGuildId && /^[\w .-]+$/.test(item.name));
  const channel = await rest("GET", "/channels/" + CHANNEL);
  return { id: bots[0].user.id, name: display(bots[0]), roleId: role.id, role: role.name, channel: channel.name };
}

async function run() {
  const target = await pickTarget();
  const pubkey = discordMessagePubkey(config, target.id);
  console.log("MENTIONS_TARGET bot=" + JSON.stringify(target.name) + " role=" + JSON.stringify(target.role));
  const posted = await rest("POST", "/channels/" + CHANNEL + "/messages", { content: label + " from discord <@" + target.id + "> <@&" + target.roleId + "> <#" + CHANNEL + ">", allowed_mentions: { parse: [] } });
  discordIds.add(posted.id);
  const bridged = await until("discord mention in zellous", async () => (await query({ kinds: [42], "#e": [root], since: startedAt, limit: 50 })).find((event) => event.content.startsWith(label + " from discord")));
  const profile = await until("mentioned profile", async () => (await query({ kinds: [0], authors: [pubkey], limit: 5 })).sort((a, b) => b.created_at - a.created_at)[0]);
  const rootTags = [["e", root, "", "root"]];
  await publish(42, rootTags, label + " from zellous @" + target.name + ", @everyone @nobody-" + label);
  const named = await until("zellous @name in discord", async () => (await recent()).find((item) => item.content.includes(label + " from zellous")));
  discordIds.add(named.id);
  await publish(42, [...rootTags, ["p", pubkey, "", "mention", target.name]], label + " tag only");
  const only = await until("zellous p tag in discord", async () => (await recent()).find((item) => item.content.includes(label + " tag only")));
  discordIds.add(only.id);
  await publish(42, [...rootTags, ["p", pubkey], ["p", getPublicKey(key), "", "mention", target.name]], label + " zellous person @" + target.name);
  const other = await until("a Zellous person with the same name stays plain", async () => (await recent()).find((item) => item.content.includes(label + " zellous person")));
  discordIds.add(other.id);
  const result = { label, unmarked: { mentions: other.mentions.map((user) => user.id) }, target, pubkey, zellous: { content: bridged.content, p: tagged(bridged), profileName: JSON.parse(profile.content).name }, discord: { content: named.content, mentions: named.mentions.map((user) => user.id), everyone: named.mention_everyone, roles: named.mention_roles.length }, tagOnly: { mentions: only.mentions.map((user) => user.id) } };
  console.log("MENTIONS_EVIDENCE " + JSON.stringify({ zellousContent: result.zellous.content, pTags: result.zellous.p.map((value) => [value[1].slice(0, 8), value[3], value[4]]), samePersonContent: other.content, discordContent: named.content, discordMentions: result.discord.mentions, everyone: result.discord.everyone, tagOnlyContent: only.content }));
  judge(result);
  console.log("MENTIONS_WITNESS_PASS label=" + label);
}

async function cleanup() {
  let failures = 0;
  for (const item of await recent()) if (item.content?.includes(label)) discordIds.add(item.id);
  for (const id of discordIds) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + id).catch(() => { failures += 1; });
  await sleep(10000);
  for (const id of zellousIds) await publish(5, [["e", id]], "deleted").catch(() => { failures += 1; });
  await sleep(5000);
  const left = (await recent()).filter((item) => item.content?.includes(label));
  const live = (await query({ kinds: [42], "#e": [root], since: startedAt, limit: 50 })).filter((event) => event.content.includes(label));
  const deleted = live.length === 0 ? [] : await query({ kinds: [5], "#e": live.map((event) => event.id), limit: 50 });
  const undeleted = live.filter((event) => !deleted.some((deletion) => deletion.pubkey === event.pubkey && deletion.tags.some((tag) => tag[1] === event.id)));
  console.log("MENTIONS_CLEANUP discordLeft=" + left.length + " zellousUndeleted=" + undeleted.length + " alreadyGoneDeletes=" + failures);
  pool.destroy();
  if (left.length > 0 || undeleted.length > 0) process.exitCode = 1;
}

try { await run(); } catch (error) { console.error("MENTIONS_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { await cleanup(); }
process.exit(process.exitCode ?? 0);
