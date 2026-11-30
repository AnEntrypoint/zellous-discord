import { acquireRelayBudget } from "../dist/relay-budget.js";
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
import { bridgedMessageEvent, channelRoot, discordMessageKey, discordProfileEvent } from "../dist/live/source.js";
import { findSecretPattern } from "../dist/redaction.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
import { scratchRoot } from "./lib/env.mjs";
import { playwriter } from "./playwriter.mjs";
import { probeStep } from "./profile-probe.mjs";

const nl = String.fromCharCode(10);
const channelId = "805320534370943016";

export function expectedProfile(config, userId, member) {
  return profileFromParts(config.discordGuildId, userId, hintFromMember(member));
}

export function assertProfileRow(row, expected, marker) {
  assert.ok(String(row.text).includes(marker), "marker not shown in the live Zellous channel");
  assert.ok(String(row.text).includes(expected.name), "Zellous row does not show the server display name " + expected.name);
  assert.ok(Array.isArray(row.images) && row.images.length > 0, "Zellous row shows no avatar image");
  assert.ok(row.images.includes(expected.avatarUrl), "Zellous row avatar is not the Discord server avatar " + expected.avatarUrl);
}

function selfTest() {
  const config = { discordGuildId: "367741339393327104" };
  const member = { nick: "Nick", avatar: "g1", user: { id: "371753800874065920", username: "user", global_name: "Global", avatar: "u1" } };
  const nick = expectedProfile(config, member.user.id, member);
  assert.equal(nick.name, "Nick");
  assert.match(nick.avatarUrl, /guilds\/367741339393327104\/users\/371753800874065920\/avatars\/g1/);
  const plain = expectedProfile(config, member.user.id, { nick: null, avatar: null, user: member.user });
  assert.equal(plain.name, "Global");
  assert.match(plain.avatarUrl, /avatars\/371753800874065920\/u1/);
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
  console.log("PROFILE_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1 + CASES.length + wrong.length));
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

async function publish(config, events) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  try {
    await acquireRelayBudget(config, events.length);
    const settled = await Promise.race([Promise.allSettled(events.flatMap(function(event) { return pool.publish(config.nostrRelays, event); })), sleep(12000).then(function() { return []; })]);
    return settled.filter(function(entry) { return entry.status === "fulfilled"; }).length;
  } finally { pool.destroy(); }
}

async function main() {
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const serverId = resolveServerId(config, ownerHex(config));
  const root = channelRoot(serverId, channelId);
  const cases = [];
  const created = await rest("POST", "/channels/" + channelId + "/messages", { content: "zdb-profile-" + randomUUID(), allowed_mentions: { parse: [] } });
  const botMarker = created.content;
  const botMember = await rest("GET", "/guilds/" + config.discordGuildId + "/members/" + String(created.author.id));
  cases.push({ label: "bot", marker: botMarker, expected: expectedProfile(config, String(created.author.id), botMember) });
  const members = await rest("GET", "/guilds/" + config.discordGuildId + "/members?limit=1000");
  const resolver = new ProfileResolver(config, async function(userId) { return await discordRequestWithToken(config.discordToken.reveal(), "GET", "/guilds/" + config.discordGuildId + "/members/" + userId); });
  const picked = pickMembers(members);
  const keys = [];
  const events = [];
  for (const item of CASES) {
    const member = picked[item.label];
    if (!member) { console.log("PROFILE_WITNESS_NOTE case " + item.label + " has no member in this guild"); continue; }
    const userId = String(member.user.id);
    const expected = expectedProfile(config, userId, member);
    assertCaseShape(item.label, member, expected, config.discordGuildId);
    const resolved = await resolver.resolve(userId, { username: member.user.username, globalName: member.user.global_name, userAvatar: member.user.avatar, memberKnown: false });
    assert.deepEqual(resolved, expected, item.label + ": the production profile resolver disagrees with Discord REST");
    const marker = "zdb-profile-" + randomUUID();
    const key = discordMessageKey(config, userId);
    keys.push(key);
    events.push(discordProfileEvent(key, expected.name, expected.avatarUrl), bridgedMessageEvent(key, root, marker, expected.name, expected.avatarUrl));
    cases.push({ label: item.label, marker, expected, userId, rest: { nick: Boolean(member.nick), guildAvatar: Boolean(member.avatar), globalName: Boolean(member.user.global_name), userAvatar: Boolean(member.user.avatar) } });
  }
  for (const required of ["nickname-and-guild-avatar", "no-nickname-no-guild-avatar"]) assert.ok(cases.some(function(item) { return item.label === required; }), "no member for the required case " + required);
  assert.ok(await publish(config, events) > 0, "no relay accepted the member witness events");
  try {
    await sleep(8000);
    const joinStep = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
    const open = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return x.getAttribute('title')==='warez-and-wonders'});if(!a)return 'missing channel';a.click();return 'clicked'})()";
    const result = await playwriter(["url=https://anentrypoint.github.io/zellous/nostr-chat/", "wait=9000", joinStep, "wait=6000", open, "wait=9000"].join(nl), ["wait=500", ...cases.map(function(item) { return probeStep(item.marker); })].join(nl));
    const rows = result.secondEvalValues.slice(-cases.length).map(function(value) { return JSON.parse(value); });
    const failures = [];
    const evidence = [];
    cases.forEach(function(item, index) {
      try { assertProfileRow(rows[index], item.expected, item.marker); console.log("PROFILE_WITNESS_CASE_PASS " + item.label + " name=" + item.expected.name + " avatar=" + item.expected.avatarUrl); evidence.push({ label: item.label, discordUserId: item.userId, restFields: item.rest, expectedName: item.expected.name, expectedAvatar: item.expected.avatarUrl, domRowText: String(rows[index].text).slice(0, 160), domAvatarMatched: rows[index].images.includes(item.expected.avatarUrl), productionResolverMatched: true, eventMarker: item.marker }); }
      catch (error) { failures.push(item.label + ": " + error.message + " row=" + JSON.stringify(rows[index])); }
    });
    assert.equal(findSecretPattern(JSON.stringify({ cases, rows })), null, "secret value in output");
    assert.equal(failures.length, 0, failures.join(" || "));
    const evidencePath = join(scratchRoot(), "zellous-discord", "profile-witness-evidence.json");
    mkdirSync(dirname(evidencePath), { recursive: true });
    writeFileSync(evidencePath, JSON.stringify({ at: new Date().toISOString(), guildId: config.discordGuildId, pin: LIVE_WIREWEAVE_PIN, cases: evidence }, null, 2), { mode: 0o600 });
    console.log("PROFILE_WITNESS_EVIDENCE " + evidencePath + " cases=" + String(evidence.length));
    console.log("PROFILE_WITNESS_PASS cases=" + String(cases.length));
  } finally {
    await rest("DELETE", "/channels/" + channelId + "/messages/" + created.id).catch(function() {});
    const deletions = events.filter(function(event) { return event.kind === 42; }).map(function(event, index) { return finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [["e", event.id]], content: "witness cleanup" }, keys[index]); });
    if (deletions.length) await publish(config, deletions).catch(function() {});
  }
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
