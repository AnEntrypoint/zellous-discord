import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MARKER = /^(?:\[[^\]]{1,80}\] )?zdb(?:test|-(?:ui-warez|ui-inference|discord|zellous|attr|profile|tags|name|dump|channel|chaos))-(?:[a-z]+-)*[0-9a-f]{8}(?![0-9a-z])/;
const LOOSE = /zdb(?:test|-[a-z]+(?:-[a-z]+)*)-[0-9a-f]{4}/;
const UPLOAD = /^https:\/\/cdn\.discordapp\.com\/attachments\/\d+\/\d+\/zdbtest-[0-9a-f]{8}(?:-z)?\.png\S*$/;
const FILE = /^zdbtest-[0-9a-f]{8}(?:-z)?\.png$/;
const CHANNEL_NAMES = ["inference", "warez-and-wonders"];
const SINCE = Date.parse("2026-11-20T00:00:00Z");

export function isTestPost(content) {
  const text = String(content).trim();
  return MARKER.test(text) || UPLOAD.test(text);
}

export function isTestMessage(message) {
  const files = message.attachments ?? [];
  return isTestPost(message.content) || (String(message.content).trim() === "" && files.length > 0 && files.every((item) => FILE.test(item.filename)));
}

export function refusals(matches, approved = new Set()) {
  const out = [];
  for (const item of matches) {
    if (!item.marked) out.push(item.side + " " + item.id + " has no test marker");
    if (!approved.has(item.id) && !["bridge-owner-key", "bridge-bot-key", "bridge-bot", "bridge-webhook"].includes(item.author)) out.push(item.side + " " + item.id + " was written by " + item.author);
  }
  return out;
}

export function listedTargets(events, listed) {
  const found = events.filter((event) => listed.has(event.id));
  const missing = [...listed].filter((id) => !found.some((event) => event.id === id));
  if (missing.length) throw new Error("listed ids not found in the test channels: " + missing.map((id) => id.slice(0, 12)).join(","));
  const unmarked = found.filter((event) => !LOOSE.test(event.content));
  if (unmarked.length) throw new Error("listed ids carry no test marker at all: " + unmarked.map((event) => event.id.slice(0, 12)).join(","));
  return found;
}

if (process.argv.includes("--self-test")) {
  const old = { id: "a", content: "zdb-dump-1795980260522" };
  const human = { id: "b", content: "hello" };
  assert.deepEqual(listedTargets([old, human], new Set(["a"])), [old]);
  assert.throws(() => listedTargets([old, human], new Set(["a", "b"])), /no test marker/);
  assert.throws(() => listedTargets([old], new Set(["a", "c"])), /not found/);
  for (const yes of ["zdbtest-13964103 reply", "[npub1hw0...xjrx] zdb-name-profile-name-4b2a11cd", "zdb-ui-warez-d0995ba4-2307-4aff", "https://cdn.discordapp.com/attachments/1/2/zdbtest-aedf0a81.png?ex=1"]) assert.ok(isTestPost(yes), yes);
  for (const no of ["hello", "the zdb bridge is great", "what does zdb-attr mean", "https://cdn.discordapp.com/attachments/1/2/cat.png", "I saw zdbtest-13964103 earlier", "look: zdb-attr-9d0aa1b2", "zdbtest-13964103x"]) assert.ok(!isTestPost(no), no);
  assert.ok(isTestMessage({ content: "", attachments: [{ filename: "zdbtest-aedf0a81.png" }] }) && !isTestMessage({ content: "my cat", attachments: [{ filename: "zdbtest-aedf0a81.png" }] }));
  const good = { side: "discord", id: "1", marked: true, author: "bridge-webhook" };
  assert.deepEqual(refusals([good]), []);
  for (const bad of [{ author: "human member" }, { author: "witness-identity" }, { author: "unknown identity with other posts" }, { author: "someone else's webhook" }, { marked: false }]) assert.equal(refusals([good, { ...good, ...bad }]).length, 1);
  const foreign = { ...good, id: "2", author: "human member" };
  assert.deepEqual(refusals([good, foreign], new Set(["2"])), []);
  assert.equal(refusals([foreign, { ...foreign, id: "3" }], new Set(["2"])).length, 1);
  assert.equal(refusals([{ ...foreign, marked: false }], new Set(["2"])).length, 1);
  console.log("TEST_POSTS_CLEANUP_SELF_TEST_PASS");
  process.exit(0);
}

const apply = process.argv.includes("--apply");
const approvedAt = process.argv.indexOf("--approved");
const approved = new Set(approvedAt > 0 ? JSON.parse(readFileSync(process.argv[approvedAt + 1], "utf8")).ids : []);
assert.ok([...approved].every((id) => /^[0-9a-f]{64}$/.test(id)), "approvals are exact event ids");
const idsAt = process.argv.indexOf("--ids");
const listed = new Set(idsAt > 0 ? JSON.parse(readFileSync(process.argv[idsAt + 1], "utf8")).ids : []);
assert.ok([...listed].every((id) => /^[0-9a-f]{64}$/.test(id)), "listed targets are exact event ids");
const verify = process.argv.includes("--verify");
const { SimplePool, verifyEvent } = await import("nostr-tools");
const { finalizeEvent, getPublicKey } = await import("nostr-tools/pure");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { bridgeSecretKey, ownerHex, resolveServerId } = await import("../dist/identity.js");
const { channelRoot, discordMessageKey } = await import("../dist/live/source.js");
const { acquireRelayBudget } = await import("../dist/relay-budget.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");
const { retireBrowserPosts } = await import("./lib/ui-retire.mjs");

const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const serverId = resolveServerId(config, ownerHex(config));
const pool = new SimplePool();
const bot = await rest("GET", "/users/@me");
const ownerKey = bridgeSecretKey(config);
assert.equal(getPublicKey(ownerKey), ownerHex(config), "the bridge key is not the owner key");
const botKey = discordMessageKey(config, bot.id);
const signers = new Map([ownerKey, botKey].map((key) => [getPublicKey(key), key]));
const guildChannels = await rest("GET", "/guilds/" + config.discordGuildId + "/channels");
const CHANNELS = guildChannels.filter((channel) => channel.type === 0 && CHANNEL_NAMES.includes(channel.name));
assert.equal(CHANNELS.length, CHANNEL_NAMES.length, "the test channels are missing or duplicated");
const members = [];
for (let after = "0"; ;) {
  const batch = await rest("GET", "/guilds/" + config.discordGuildId + "/members?limit=1000&after=" + after);
  members.push(...batch);
  if (batch.length < 1000) break;
  after = batch.at(-1).user.id;
}
const derived = new Map(members.map((member) => [getPublicKey(discordMessageKey(config, member.user.id)), member.user]));

async function allEvents(filter) {
  const seen = new Map();
  for (let until = Math.floor(Date.now() / 1000) + 60; ;) {
    const batch = await pool.querySync(config.nostrRelays, { ...filter, until, limit: 500 }, { maxWait: 8000 });
    const fresh = batch.filter((event) => !seen.has(event.id) && verifyEvent(event));
    for (const event of fresh) seen.set(event.id, event);
    if (fresh.length === 0) return [...seen.values()];
    until = Math.min(...fresh.map((event) => event.created_at));
  }
}

async function removalsOf(events) {
  const byId = new Map(events.map((event) => [event.id, event]));
  const removed = new Map();
  const ids = [...byId.keys()];
  for (let at = 0; at < ids.length; at += 50) {
    for (const removal of await pool.querySync(config.nostrRelays, { kinds: [5], "#e": ids.slice(at, at + 50), limit: 500 }, { maxWait: 8000 })) {
      for (const tag of removal.tags) if (tag[0] === "e" && byId.get(tag[1])?.pubkey === removal.pubkey && verifyEvent(removal)) removed.set(tag[1], removal);
    }
  }
  return removed;
}

const zellousAll = [];
const discordAll = [];
const ourHooks = new Set();
for (const channel of CHANNELS) {
  zellousAll.push(...(await allEvents({ kinds: [42], "#e": [channelRoot(serverId, channel.id)] })).map((event) => ({ ...event, channelName: channel.name })));
  for (const hook of await rest("GET", "/channels/" + channel.id + "/webhooks")) if (hook.application_id === bot.id || hook.user?.id === bot.id) ourHooks.add(hook.id);
  for (let before = ""; ;) {
    const batch = await rest("GET", "/channels/" + channel.id + "/messages?limit=100" + (before ? "&before=" + before : ""));
    discordAll.push(...batch.map((message) => ({ ...message, channel: channel.id, channelName: channel.name })));
    if (batch.length < 100 || Date.parse(batch.at(-1).timestamp) < SINCE) break;
    before = batch.at(-1).id;
  }
}
const removedBefore = await removalsOf(zellousAll);
const testEvents = listed.size ? listedTargets(zellousAll, listed) : zellousAll.filter((event) => isTestPost(event.content));
const zellous = testEvents.filter((event) => !removedBefore.has(event.id));
const discord = listed.size ? [] : discordAll.filter((message) => isTestMessage(message));

const classes = new Map();
async function classify(pubkey) {
  if (classes.has(pubkey)) return classes.get(pubkey);
  let found;
  if (pubkey === ownerHex(config)) found = "bridge-owner-key";
  else if (pubkey === getPublicKey(botKey)) found = "bridge-bot-key";
  else if (derived.has(pubkey) && !derived.get(pubkey).bot) found = "human member";
  else {
    const posts = await allEvents({ kinds: [42], authors: [pubkey] });
    found = posts.every((event) => isTestPost(event.content)) ? "witness-identity" : "unknown identity with other posts";
  }
  classes.set(pubkey, found);
  return found;
}

const matches = [];
for (const event of zellous) matches.push({ side: "zellous", id: event.id, marked: isTestPost(event.content) || listed.has(event.id), author: await classify(event.pubkey), pubkey: event.pubkey, content: event.content, channelName: event.channelName });
for (const message of discord) {
  let author = "human member";
  if (message.webhook_id) author = ourHooks.has(message.webhook_id) ? "bridge-webhook" : "someone else's webhook";
  else if (message.author.id === bot.id) author = "bridge-bot";
  else if (message.author.bot) author = "another bot";
  if (author === "bridge-webhook") {
    const source = testEvents.find((event) => message.content.includes(event.content));
    if (source && !["bridge-owner-key", "bridge-bot-key", "witness-identity"].includes(await classify(source.pubkey))) author = "our webhook relaying " + (await classify(source.pubkey));
  }
  matches.push({ side: "discord", id: message.id, marked: isTestMessage(message), author, content: message.content || message.attachments.map((item) => item.filename).join(" "), channelName: message.channelName });
}

const tally = (list, key) => Object.fromEntries([...list.reduce((map, item) => map.set(key(item), (map.get(key(item)) ?? 0) + 1), new Map())].sort());
const kindOf = (item) => item.content.match(/zdb(?:test|-[a-z]+(?:-[a-z]+)*?)(?=-[0-9a-f]{8})/)?.[0] ?? "upload";
const loose = [...zellousAll.filter((event) => !removedBefore.has(event.id) && LOOSE.test(event.content) && !isTestPost(event.content)).map((event) => "zellous " + event.content.slice(0, 90)), ...discordAll.filter((message) => LOOSE.test(message.content) && !isTestMessage(message)).map((message) => "discord " + (message.author.bot ? "bot " : "human ") + message.content.slice(0, 90))];
const signable = matches.filter((item) => item.side === "zellous" && signers.has(item.pubkey)).length;
const browser = matches.filter((item) => item.side === "zellous" && !signers.has(item.pubkey) && item.content.startsWith("zdb-ui-")).length;
console.log("TEST_POSTS zellous=" + zellous.length + " signable=" + signable + " browser=" + browser + " other=" + (zellous.length - signable - browser) + " discord=" + discord.length + " scanned zellous=" + zellousAll.length + " discord=" + discordAll.length + " members=" + members.length + " webhooks=" + ourHooks.size);
console.log("TEST_POSTS_AUTHORS " + JSON.stringify(tally(matches, (item) => item.side + " " + item.author)));
console.log("TEST_POSTS_KINDS " + JSON.stringify(tally(matches, (item) => item.side + " " + kindOf(item))));
console.log("TEST_POSTS_DAYS " + JSON.stringify(tally([...zellous.map((event) => new Date(event.created_at * 1000).toISOString()), ...discord.map((message) => message.timestamp)], (at) => at.slice(5, 10))));
for (const key of Object.keys(tally(matches, (item) => item.side + " " + item.author + " " + kindOf(item)))) { const item = matches.find((entry) => entry.side + " " + entry.author + " " + kindOf(entry) === key); console.log("TEST_POSTS_SAMPLE " + key + " | " + item.content.slice(0, 80)); }
console.log("TEST_POSTS_NOT_MATCHED " + loose.length + (loose.length ? "\n  " + loose.slice(0, 15).join("\n  ") : ""));
const refused = refusals(matches, approved);
console.log("TEST_POSTS_APPROVED " + matches.filter((item) => approved.has(item.id)).length + " of " + approved.size + " approved ids are among the matches");
console.log("TEST_POSTS_REFUSALS " + refused.length + (refused.length ? "\n  " + refused.slice(0, 15).join("\n  ") : ""));

const backupPath = join(config.bridgeStateDir, "test-posts-backup.json");
if (verify) {
  const backup = JSON.parse(readFileSync(backupPath, "utf8"));
  const present = new Set(discordAll.map((message) => message.id));
  const missing = backup.untouched.discord.filter((item) => !present.has(item.id));
  const seen = new Set(zellousAll.map((event) => event.id));
  const untouched = new Set(backup.untouched.zellous);
  const lost = backup.untouched.zellous.filter((id) => !seen.has(id));
  const newlyRemoved = [...removedBefore.keys()].filter((id) => untouched.has(id));
  const targets = backup.events.map((event) => event.id);
  const unremoved = targets.filter((id) => seen.has(id) && !removedBefore.has(id));
  console.log("TEST_POSTS_VERIFY remaining zellous=" + zellous.length + " discord=" + discord.length + " discord targets present=" + backup.messages.filter((message) => present.has(message.id)).length + "/" + backup.messages.length + " zellous targets without a removal=" + unremoved.length + "/" + targets.length);
  console.log("TEST_POSTS_UNTOUCHED discord checked=" + backup.untouched.discord.length + " gone=" + missing.length + " human gone=" + missing.filter((item) => item.human).length + " zellous checked=" + untouched.size + " not served=" + lost.length + " newly removed=" + newlyRemoved.length);
  for (const relay of config.nostrRelays) {
    const served = new Set();
    const honoured = new Set();
    for (let at = 0; at < targets.length; at += 50) {
      const ids = targets.slice(at, at + 50);
      for (const event of await pool.querySync([relay], { ids, limit: 100 }, { maxWait: 8000 })) served.add(event.id);
      for (const removal of await pool.querySync([relay], { kinds: [5], "#e": ids, limit: 500 }, { maxWait: 8000 })) for (const tag of removal.tags) if (tag[0] === "e" && ids.includes(tag[1])) honoured.add(tag[1]);
    }
    console.log("TEST_POSTS_RELAY " + relay + " still serves originals=" + served.size + " holds a removal for=" + honoured.size + " serves an original with no removal=" + [...served].filter((id) => !honoured.has(id)).length);
  }
  process.exit(0);
}
if (!apply) {
  console.log("TEST_POSTS_DRY_RUN nothing was removed; add --apply to remove them");
  process.exit(0);
}
assert.equal(refused.length, 0, "refusing to remove anything: a match failed a safeguard");
assert.ok(!existsSync(backupPath), "a backup already exists; move it before another run");
const matched = new Set(matches.map((item) => item.id));
writeFileSync(backupPath, JSON.stringify({ at: new Date().toISOString(), events: zellous, messages: discord, untouched: { discord: discordAll.filter((message) => !matched.has(message.id)).map((message) => ({ id: message.id, human: !message.author.bot && !message.webhook_id })), zellous: zellousAll.filter((event) => !matched.has(event.id) && !removedBefore.has(event.id)).map((event) => event.id) } }), { mode: 0o600, flag: "wx" });
console.log("TEST_POSTS_BACKUP written events=" + zellous.length + " messages=" + discord.length);
let discordRemoved = 0;
const discordFailed = [];
for (const message of discord) {
  try { await rest("DELETE", "/channels/" + message.channel + "/messages/" + message.id); discordRemoved += 1; } catch (error) { discordFailed.push(message.id + " " + String(error.message).slice(0, 80)); }
  await sleep(1500);
}
console.log("TEST_POSTS_DISCORD removed=" + discordRemoved + " failed=" + discordFailed.length + (discordFailed.length ? " " + discordFailed.join("; ") : ""));
for (const event of zellous) if (!signers.has(event.pubkey) && approved.has(event.id) && derived.has(event.pubkey)) signers.set(event.pubkey, discordMessageKey(config, derived.get(event.pubkey).id));
const own = new Map();
for (const event of zellous) own.set(event.pubkey, [...(own.get(event.pubkey) ?? []), event]);
for (const [pubkey, events] of own) {
  for (let at = 0; at < events.length; at += 40) {
    const ids = events.slice(at, at + 40).map((event) => event.id);
    if (signers.has(pubkey)) {
      await acquireRelayBudget(config, 1);
      const removal = finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: ids.map((id) => ["e", id]), content: "test post removed" }, signers.get(pubkey));
      const outcomes = await Promise.allSettled(pool.publish(config.nostrRelays, removal));
      console.log("TEST_POSTS_REMOVAL " + pubkey.slice(0, 8) + " ids=" + ids.length + " relays=" + outcomes.filter((outcome) => outcome.status === "fulfilled").length);
    }
  }
}
for (const [pubkey, events] of own) {
  if (signers.has(pubkey) || !events.every((event) => event.content.startsWith("zdb-ui-") && approved.has(event.id))) continue;
  for (let at = 0; at < events.length; at += 40) {
    const ids = events.slice(at, at + 40).map((event) => event.id);
    try { await retireBrowserPosts(pubkey, ids); console.log("TEST_POSTS_BROWSER " + pubkey.slice(0, 8) + " published a removal for " + ids.length); } catch (error) { console.log("TEST_POSTS_BROWSER " + pubkey.slice(0, 8) + " not retired " + ids.length + ": " + String(error.message).slice(0, 120)); }
  }
}
console.log("TEST_POSTS_APPLIED run --verify after a minute");
process.exit(0);
