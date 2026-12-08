import { acquireRelayBudget } from "../dist/relay-budget.js";
import { friendlyGuestName } from "../dist/live/names.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LIVE_WIREWEAVE_PIN, loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent } from "nostr-tools/pure";
import { discordRequestWithToken } from "../dist/discord-rest.js";
import { hintFromMember, ProfileResolver, profileFromParts } from "../dist/live/profile.js";
import { bridgedMessageEvent, channelRoot, discordProfileEvent } from "../dist/live/source.js";
import { findSecretPattern } from "../dist/redaction.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
import { scratchRoot } from "./lib/env.mjs";
import { playwriterReadOnly } from "./playwriter.mjs";
import { anchorExists, guardMs, loadFactor, until, waitFor, stated } from "./lib/wait.mjs";
import { probeStep } from "./profile-probe.mjs";
import { cleanAll, missingRemovals, selfTestCleanup } from "./lib/witness-cleanup.mjs";
import { assertAttribution } from "./lib/attribution.mjs";
import { chooseExpectedName, lookupExpectedName } from "./lib/zellous-name.mjs";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { dtag } from "../dist/nostr.js";
import { visibleDiscordContent } from "../dist/live/source.js";
import { testChannelId } from "./lib/test-channel.mjs";

const nl = String.fromCharCode(10);
const channelId = testChannelId();

export function expectedProfile(config, userId, member) {
  return profileFromParts(config.discordGuildId, userId, hintFromMember(member));
}

export function assertProfileRow(row, expected, marker) {
  assert.ok(String(row.text).includes(marker), "marker not shown in the live Zellous channel");
  assert.ok(String(row.text).includes(expected.name), "Zellous row does not show the server display name " + expected.name);
  assert.ok(Array.isArray(row.images) && row.images.length > 0, "Zellous row shows no avatar image");
  assert.ok(row.images.includes(expected.avatarUrl), "Zellous row avatar is not the Discord server avatar " + expected.avatarUrl);
}

export function assertNameRow(message, expectedName, marker, pubkey, options = {}) {
  const row = typeof message === "string" ? { content: message } : message;
  assert.ok(String(row.content).includes(marker), "marker not in the Discord message");
  const seen = assertAttribution(row, expectedName, marker, { avatar: options.avatar === true, requireWebhook: options.requireWebhook === true });
  if (expectedName !== friendlyGuestName(pubkey)) assert.ok(!/^npub1/.test(seen.name), "npub shown as the author where the author has the name " + expectedName);
  return seen;
}

function nameSelfTest() {
  const serverId = "test-server";
  const pubkey = "5db360ba057d70b60bc3514011c3998e77e8d7ddceaab6ce5a77b5b45371097e";
  const profile = function(at, body) { return { kind: 0, pubkey, created_at: at, tags: [], content: JSON.stringify(body) }; };
  const nick = function(at, value) { return { kind: 30078, pubkey, created_at: at, tags: [["d", dtag("nick", serverId)]], content: JSON.stringify({ nick: value }) }; };
  assert.equal(chooseExpectedName([], pubkey, serverId), friendlyGuestName(pubkey));
  assert.equal(chooseExpectedName([profile(1, { name: "Ann" })], pubkey, serverId), "Ann");
  assert.equal(chooseExpectedName([profile(1, { name: "Ann" }), profile(2, { name: "Bea" })], pubkey, serverId), "Bea");
  assert.equal(chooseExpectedName([profile(1, { display_name: "Dee" })], pubkey, serverId), "Dee");
  assert.equal(chooseExpectedName([profile(1, { username: "ann_u" })], pubkey, serverId), "ann_u");
  assert.equal(chooseExpectedName([profile(1, { display_name: "Dee", username: "dee_u" })], pubkey, serverId), "Dee");
  assert.equal(chooseExpectedName([profile(1, { name: "Ann" }), nick(1, "Nic")], pubkey, serverId), "Nic");
  assert.equal(chooseExpectedName([profile(1, { name: "Ann" }), { ...nick(5, "Nic"), tags: [["d", "zellous-nick:other"]] }], pubkey, serverId), "Ann");
  const marker = "zdb-name-x";
  assertNameRow("[Ann] " + marker, "Ann", marker, pubkey);
  assertNameRow({ content: marker, webhook_id: "1", author: { username: "Ann", avatar: "abc" } }, "Ann", marker, pubkey, { avatar: true, requireWebhook: true });
  for (const [row, label] of [[{ content: marker, webhook_id: "1", author: { username: "Bea", avatar: "abc" } }, "wrong webhook name"], [{ content: "[Ann] " + marker, webhook_id: "1", author: { username: "Ann", avatar: "abc" } }, "prefix text inside a webhook post"], [{ content: marker, webhook_id: "1", author: { username: "Ann", avatar: null } }, "missing avatar"]]) {
    let threw = false;
    try { assertNameRow(row, "Ann", marker, pubkey, { avatar: true }); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  assertNameRow("[" + friendlyGuestName(pubkey) + "] " + marker, friendlyGuestName(pubkey), marker, pubkey);
  const bad = [
    ["[" + friendlyGuestName(pubkey) + "] " + marker, "Ann", "npub prefix where a name exists"],
    ["[Ann] " + marker, "Nic", "profile name where a nick exists"],
    ["[Ann] other", "Ann", "missing marker"],
    ["[Ann]" + marker, "Ann", "malformed prefix"]
  ];
  for (const [content, expected, label] of bad) {
    let threw = false;
    try { assertNameRow(content, expected, marker, pubkey); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  return 8 + 2 + 4 + bad.length;
}

async function namesStage(config, rest, serverId, root) {
  const run = randomUUID().slice(0, 8);
  const identities = [
    { label: "profile-name", key: generateSecretKey(), profile: { name: "zdbn-" + run, picture: "https://cdn.discordapp.com/embed/avatars/2.png" }, nick: null, expectName: "zdbn-" + run, avatar: true },
    { label: "no-profile", key: generateSecretKey(), profile: null, nick: null, expectName: null },
    { label: "nick-over-profile", key: generateSecretKey(), profile: { name: "zdbo-" + run }, nick: "zdbnick-" + run, nickAvatar: "https://cdn.discordapp.com/embed/avatars/3.png", expectName: "zdbnick-" + run, avatar: true }
  ];
  const now = Math.floor(Date.now() / 1000);
  const setup = [];
  for (const item of identities) {
    item.pubkey = getPublicKey(item.key);
    item.marker = "zdb-name-" + item.label + "-" + run;
    if (item.profile) setup.push(finalizeEvent({ kind: 0, created_at: now, tags: [], content: JSON.stringify(item.profile) }, item.key));
    if (item.nick) setup.push(finalizeEvent({ kind: 30078, created_at: now, tags: [["d", dtag("nick", serverId)]], content: JSON.stringify({ nick: item.nick, avatar: item.nickAvatar ?? "" }) }, item.key));
  }
  const posts = identities.map(function(item) { return finalizeEvent({ kind: 42, created_at: now + 1, tags: [["e", root, "", "root"]], content: item.marker }, item.key); });
  const messageIds = [];
  try {
    assert.ok(await publish(config, setup) > 0, "no relay accepted the name witness profiles");
    for (const item of identities) item.expected = item.expectName ?? friendlyGuestName(item.pubkey);
    for (const item of identities) await waitFor(item.label + " name on relays", 3000, async function() { return await lookupExpectedName(config, serverId, item.pubkey) === item.expected; });
    assert.ok(await publish(config, posts) > 0, "no relay accepted the name witness messages");
    const found = new Map();
    await waitFor("name witness messages in Discord", 20000, async function() {
      const list = await rest("GET", "/channels/" + channelId + "/messages?limit=50");
      for (const item of identities) {
        const message = list.find(function(entry) { return String(entry.content).includes(item.marker); });
        if (message && !found.has(item.label)) { found.set(item.label, message); messageIds.push(String(message.id)); }
      }
      return found.size === identities.length;
    }, { intervalMs: 2000 }).catch(function(error) { console.log("PROFILE_WITNESS_NOTE " + error.message); });
    const lines = [];
    let webhookRows = 0;
    for (const item of identities) {
      const message = found.get(item.label);
      assert.ok(message, item.label + ": the Zellous message never reached Discord");
      assertNameRow(message, item.expected, item.marker, item.pubkey, { avatar: item.avatar === true, requireWebhook: process.env.WEBHOOK_REQUIRED === "1" });
      if (message.webhook_id) webhookRows += 1;
      lines.push(item.label + "=" + (item.profile || item.nick ? "named" : "npub-fallback"));
    }
    await sleep(Math.round(4000 * loadFactor()));
    for (const item of identities) {
      const echoed = (await relayEvents(config, root, item.marker)).length;
      assert.equal(echoed, 1, item.label + ": the Zellous message exists " + String(echoed) + " times on the relays, the bridge echoed it back");
    }
    const after = await rest("GET", "/channels/" + channelId + "/messages?limit=50");
    for (const item of identities) assert.equal(after.filter(function(entry) { return String(entry.content).includes(item.marker); }).length, 1, item.label + ": duplicated in Discord");
    console.log("PROFILE_WITNESS_NAMES_PASS " + lines.join(" ") + " webhookRows=" + String(webhookRows));
  } finally {
    const signed = [...posts, ...setup].map(function(event) { return { event, key: identities.find(function(item) { return item.pubkey === event.pubkey; }).key }; });
    await cleanAll([...messageIds.map(function(id) { return ["discord copy " + id, function() { return removeDiscord(rest, id); }]; }), ["name witness events", function() { return removeAndConfirm(config, signed); }]]);
  }
}

function selfTest() {
  const nameCases = nameSelfTest();
  const config = { discordGuildId: "367741339393327104" };
  const member = { nick: "Nick", avatar: "g1", user: { id: "400000000000000099", username: "user", global_name: "Global", avatar: "u1" } };
  const nick = expectedProfile(config, member.user.id, member);
  assert.equal(nick.name, "Nick");
  assert.match(nick.avatarUrl, /guilds\/367741339393327104\/users\/400000000000000099\/avatars\/g1/);
  const plain = expectedProfile(config, member.user.id, { nick: null, avatar: null, user: member.user });
  assert.equal(plain.name, "Global");
  assert.match(plain.avatarUrl, /avatars\/400000000000000099\/u1/);
  const marker = "zdb-profile-x";
  assertProfileRow({ text: "Nick 10:00 " + marker, images: [nick.avatarUrl] }, nick, marker);
  const cases = [
    [{ text: "user 10:00 " + marker, images: [nick.avatarUrl] }, "raw username where a nickname exists"],
    [{ text: "Nick 10:00 " + marker, images: [] }, "missing avatar"],
    [{ text: "Nick 10:00 " + marker, images: [plain.avatarUrl] }, "wrong avatar"],
    [{ text: "Nick 10:00", images: [nick.avatarUrl] }, "missing marker"]
  ];
  for (const [row, label] of cases) {
    let threw = false;
    try { assertProfileRow(row, nick, marker); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  const roster = [
    { nick: null, avatar: null, user: { id: "1", global_name: "G1", avatar: "u" } },
    { nick: "A", avatar: null, user: { id: "2", global_name: "G2", avatar: "u" } },
    { nick: "B", avatar: "g", user: { id: "3", global_name: "G3", avatar: "u" } },
    { nick: null, avatar: "g", user: { id: "4", global_name: "G4", avatar: "u" } },
    { nick: null, avatar: null, user: { id: "5", global_name: null, username: "name5", avatar: "u" } },
    { nick: null, avatar: null, user: { id: "6", global_name: "G6", avatar: null } },
    { nick: "C", avatar: "g", user: { id: "7", bot: true } }
  ];
  const picked = pickMembers(roster);
  assert.equal(picked["nickname-and-guild-avatar"].user.id, "3");
  assert.equal(picked["nickname-only"].user.id, "2");
  assert.equal(picked["guild-avatar-only"].user.id, "4");
  assert.equal(picked["no-nickname-no-guild-avatar"].user.id, "1");
  assert.equal(picked["username-only"].user.id, "5");
  assert.equal(picked["default-avatar"].user.id, "6");
  for (const item of CASES) {
    const member = picked[item.label];
    assertCaseShape(item.label, member, expectedProfile(config, member.user.id, member), config.discordGuildId);
  }
  const wrong = [
    ["nickname-only", roster[1], { name: "G2", avatarUrl: expectedProfile(config, "2", roster[1]).avatarUrl }],
    ["guild-avatar-only", roster[3], expectedProfile(config, "4", { ...roster[3], avatar: null })],
    ["username-only", roster[4], { name: "G5", avatarUrl: expectedProfile(config, "5", roster[4]).avatarUrl }],
    ["default-avatar", roster[5], { name: "G6", avatarUrl: "https://cdn.discordapp.com/avatars/6/x.png?size=128" }]
  ];
  for (const [label, member, expected] of wrong) {
    let threw = false;
    try { assertCaseShape(label, member, expected, config.discordGuildId); } catch { threw = true; }
    assert.ok(threw, label + " wrong shape did not fail");
  }
  const fake = standIns("selftest");
  const memberKeys = roster.map(function(entry) { return entry.user.id; });
  assert.equal(new Set(fake.map(function(item) { return getPublicKey(item.key); })).size, CASES.length);
  assert.ok(fake.every(function(item) { return item.expected.name.startsWith("zdbp-") && !memberKeys.some(function(id) { return item.expected.avatarUrl.includes("/avatars/" + id + "/"); }); }), "a stand-in carries a member's name or avatar");
  assert.ok(!/discordMessageKey\(/.test(main.toString() + namesStage.toString()), "the witness signs as a member again");
  console.log("PROFILE_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1 + CASES.length + wrong.length + nameCases + selfTestCleanup()));
}

export const CASES = [
  { label: "nickname-and-guild-avatar", match: function(member) { return Boolean(member.nick) && Boolean(member.avatar); } },
  { label: "nickname-only", match: function(member) { return Boolean(member.nick) && !member.avatar; } },
  { label: "guild-avatar-only", match: function(member) { return !member.nick && Boolean(member.avatar); } },
  { label: "no-nickname-no-guild-avatar", match: function(member) { return !member.nick && !member.avatar && Boolean(member.user.global_name) && Boolean(member.user.avatar); } },
  { label: "username-only", match: function(member) { return !member.nick && !member.avatar && !member.user.global_name; } },
  { label: "default-avatar", match: function(member) { return !member.nick && !member.avatar && !member.user.avatar; } }
];

export function pickMembers(members) {
  const real = members.filter(function(member) { return member.user && !member.user.bot; });
  const used = new Set();
  const picked = {};
  for (const item of CASES) {
    const found = real.find(function(member) { return !used.has(member.user.id) && item.match(member); }) ?? null;
    if (found) used.add(found.user.id);
    picked[item.label] = found;
  }
  return picked;
}

export function assertCaseShape(label, member, expected, guildId) {
  const id = String(member.user.id);
  const guildPath = "/guilds/" + guildId + "/users/" + id + "/avatars/";
  const userPath = "/avatars/" + id + "/";
  if (label === "bot") return;
  if (member.nick) assert.equal(expected.name, member.nick, label + ": the name is not the server nickname");
  else if (member.user.global_name) assert.equal(expected.name, member.user.global_name, label + ": the name is not the global display name");
  else assert.equal(expected.name, member.user.username, label + ": the name is not the username");
  if (member.avatar) assert.ok(expected.avatarUrl.includes(guildPath + member.avatar), label + ": the avatar is not the guild avatar");
  else if (member.user.avatar) assert.ok(expected.avatarUrl.includes(userPath + member.user.avatar), label + ": the avatar is not the user avatar");
  else assert.match(expected.avatarUrl, /\/embed\/avatars\/[0-5]\.png$/, label + ": the avatar is not a Discord default");
}

async function relayEvents(config, root, marker) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  try {
    const found = await pool.querySync(config.nostrRelays, { kinds: [42], "#e": [root], since: Math.floor(Date.now() / 1000) - 300, limit: 100 }, { maxWait: 8000 });
    return found.filter(function(event) { return String(event.content).includes(marker); });
  } finally { pool.destroy(); }
}

async function publish(config, events) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  try {
    await acquireRelayBudget(config, events.length);
    const settled = await Promise.race([Promise.allSettled(events.flatMap(function(event) { return pool.publish(config.nostrRelays, event); })), sleep(guardMs(3000)).then(function() { return []; })]);
    return settled.filter(function(entry) { return entry.status === "fulfilled"; }).length;
  } finally { pool.destroy(); }
}

export function standIns(run) {
  return CASES.map(function(item, index) {
    const key = generateSecretKey();
    return { label: item.label, key, expected: { name: "zdbp-" + run + "-" + String(index), avatarUrl: "https://cdn.discordapp.com/embed/avatars/" + String(index % 6) + ".png" } };
  });
}

async function removeAndConfirm(config, signed) {
  const removals = signed.map(function(item) { return finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [["e", item.event.id]], content: "witness cleanup" }, item.key); });
  const posted = signed.map(function(item) { return item.event; });
  assert.ok(await publish(config, removals) > 0, "no relay accepted the removals");
  let missing = posted.map(function(event) { return event.id; });
  await waitFor("removals on relays", 6000, async function() {
    const pool = new SimplePool();
    try { missing = missingRemovals(posted, await pool.querySync(config.nostrRelays, { kinds: [5], "#e": posted.map(function(event) { return event.id; }), limit: 100 }, { maxWait: 8000 })); } finally { pool.destroy(); }
    return missing.length === 0;
  }, { intervalMs: 2000 }).catch(function(error) { console.log("PROFILE_WITNESS_NOTE " + error.message); });
  assert.equal(missing.length, 0, "removals not on any relay for " + missing.map(function(id) { return id.slice(0, 8); }).join(","));
}

async function removeDiscord(rest, id) {
  await rest("DELETE", "/channels/" + channelId + "/messages/" + id);
}

async function confirmMirrorRemoved(config, mirrored) {
  let left = mirrored.map(function(event) { return event.id; });
  assert.ok(left.length > 0, "the Zellous copy of the bot message was never seen, so its removal cannot be checked");
  await waitFor("mirror removed on relays", 10000, async function() {
    const pool = new SimplePool();
    try { left = missingRemovals(mirrored, await pool.querySync(config.nostrRelays, { kinds: [5], "#e": mirrored.map(function(event) { return event.id; }), limit: 50 }, { maxWait: 8000 })); } finally { pool.destroy(); }
    return left.length === 0;
  }, { intervalMs: 2000 }).catch(function(error) { console.log("PROFILE_WITNESS_NOTE " + error.message); });
  assert.equal(left.length, 0, "the Zellous copy of the bot message was not removed: " + left.join(",").slice(0, 80));
}

async function main() {
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const serverId = resolveServerId(config, ownerHex(config));
  const root = channelRoot(serverId, channelId);
  const cases = [];
  const members = await rest("GET", "/guilds/" + config.discordGuildId + "/members?limit=1000");
  const resolver = new ProfileResolver(config, async function(userId) { return await discordRequestWithToken(config.discordToken.reveal(), "GET", "/guilds/" + config.discordGuildId + "/members/" + userId); });
  const picked = pickMembers(members);
  const resolved = [];
  for (const item of CASES) {
    const member = picked[item.label];
    if (!member) { console.log("PROFILE_WITNESS_NOTE case " + item.label + " has no member in this guild"); continue; }
    const userId = String(member.user.id);
    const expected = expectedProfile(config, userId, member);
    assertCaseShape(item.label, member, expected, config.discordGuildId);
    assert.deepEqual(await resolver.resolve(userId, { username: member.user.username, globalName: member.user.global_name, userAvatar: member.user.avatar, memberKnown: false }), expected, item.label + ": the production profile resolver disagrees with Discord REST");
    resolved.push(item.label);
  }
  for (const required of ["nickname-and-guild-avatar", "no-nickname-no-guild-avatar"]) assert.ok(resolved.includes(required), "no member for the required case " + required);
  console.log("PROFILE_WITNESS_RESOLVER_PASS cases=" + String(resolved.length) + " readOnly=true");
  const posts = [];
  const events = [];
  for (const item of standIns(randomUUID().slice(0, 8))) {
    const marker = "zdb-profile-" + randomUUID();
    const post = bridgedMessageEvent(item.key, root, marker, item.expected.name, item.expected.avatarUrl);
    events.push(discordProfileEvent(item.key, item.expected.name, item.expected.avatarUrl), post);
    posts.push({ event: post, key: item.key });
    cases.push({ label: item.label, marker, expected: item.expected });
  }
  const botMarker = "zdb-profile-" + randomUUID();
  let created = null;
  let namesFailure = null;
  let mirrored = [];
  try {
    created = await rest("POST", "/channels/" + channelId + "/messages", { content: botMarker, allowed_mentions: { parse: [] } });
    const botMember = await rest("GET", "/guilds/" + config.discordGuildId + "/members/" + String(created.author.id));
    cases.unshift({ label: "bot", marker: botMarker, expected: expectedProfile(config, String(created.author.id), botMember) });
    assert.ok(await publish(config, events) > 0, "no relay accepted the witness events");
    mirrored = await waitFor("bot message mirrored", 10000, async function() { const seen = await relayEvents(config, root, botMarker); return seen.length > 0 ? seen : null; }, { intervalMs: 2000 });
    const joinStep = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
    const open = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return String(x.getAttribute('title')).split(': published by the bridge')[0]==='warez-and-wonders'});if(!a)return 'missing channel';a.click();return 'clicked'})()";
    const probed = "[" + cases.map(function(item) { return probeStep(item.marker).slice(5); }).join(",") + "].map(function(text){return JSON.parse(text)})";
    const wanted = JSON.stringify(cases.map(function(item) { return [item.expected.name, item.expected.avatarUrl]; }));
    const shown = until("rows", "(function(){var rows=" + probed + ";return " + wanted + ".every(function(want,index){return String(rows[index].text).indexOf(want[0])>=0&&rows[index].images.indexOf(want[1])>=0})})()", 15000, { soft: true, guard: guardMs(4000), state: "view" });
    const result = await playwriterReadOnly([stated("server", joinStep), until("channel listed", anchorExists("warez-and-wonders"), 8000, { state: "server" }), stated("view", open)].join(nl), shown, "eval=JSON.stringify(" + probed + ")");
    const rows = JSON.parse(result.evalValuesByBody[2].at(-1));
    assert.equal(rows.length, cases.length, "the browser did not answer for every case");
    const failures = [];
    const evidence = [];
    cases.forEach(function(item, index) {
      try { assertProfileRow(rows[index], item.expected, item.marker); console.log("PROFILE_WITNESS_CASE_PASS " + item.label + " identity=" + (item.label === "bot" ? "bridge-bot" : "throwaway")); evidence.push({ label: item.label, expectedName: item.expected.name, expectedAvatar: item.expected.avatarUrl, domRowText: String(rows[index].text).slice(0, 160), domAvatarMatched: rows[index].images.includes(item.expected.avatarUrl), eventMarker: item.marker }); }
      catch (error) { failures.push(item.label + ": " + error.message + " row=" + JSON.stringify(rows[index])); }
    });
    assert.equal(findSecretPattern(JSON.stringify({ cases, rows })), null, "secret value in output");
    assert.equal(failures.length, 0, failures.join(" || "));
    const evidencePath = join(scratchRoot(), "zellous-discord", "profile-witness-evidence.json");
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, JSON.stringify({ at: new Date().toISOString(), guildId: config.discordGuildId, pin: LIVE_WIREWEAVE_PIN, resolverCases: resolved, cases: evidence }, null, 2), { mode: 0o600 });
    console.log("PROFILE_WITNESS_EVIDENCE " + evidencePath + " cases=" + String(evidence.length));
    await namesStage(config, rest, serverId, root);
  } catch (error) {
    namesFailure = error;
    console.error("PROFILE_WITNESS_FAILED " + error.message);
    throw error;
  } finally {
    const steps = [["throwaway posts", function() { return removeAndConfirm(config, posts); }]];
    if (created) steps.push(["bot message", async function() { await removeDiscord(rest, created.id); await confirmMirrorRemoved(config, mirrored); }]);
    await cleanAll(steps);
    if (!namesFailure) console.log("PROFILE_WITNESS_CLEAN removed=" + String(posts.length + (created ? 1 : 0)));
  }
  console.log("PROFILE_WITNESS_PASS cases=" + String(cases.length));
}

if (process.argv.includes("--self-test")) selfTest();
else if (process.argv.includes("--names")) {
  const config = loadConfigFromEnvFile();
  await namesStage(config, createDiscordRequest(config), resolveServerId(config, ownerHex(config)), channelRoot(resolveServerId(config, ownerHex(config)), channelId));
} else await main();
