import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent } from "nostr-tools/pure";
import { hintFromMember, profileFromParts } from "../dist/live/profile.js";
import { bridgedMessageEvent, channelRoot, discordMessageKey, discordProfileEvent } from "../dist/live/source.js";
import { findSecretPattern } from "../dist/redaction.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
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
  const picked = pickMembers([{ nick: null, avatar: null, user: { id: "1" } }, { nick: "A", avatar: null, user: { id: "2" } }, { nick: "B", avatar: "g", user: { id: "3" } }, { nick: "C", avatar: "g", user: { id: "4", bot: true } }]);
  assert.equal(picked.nickAvatar.user.id, "3");
  assert.equal(picked.plain.user.id, "1");
  console.log("PROFILE_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

export function pickMembers(members) {
  const real = members.filter(function(member) { return member.user && !member.user.bot; });
  const nickAvatar = real.find(function(member) { return member.nick && member.avatar; });
  const nick = real.find(function(member) { return member.nick && !member.avatar; }) ?? real.find(function(member) { return member.nick; });
  const plain = real.find(function(member) { return !member.nick && !member.avatar; });
  return { nickAvatar: nickAvatar ?? null, nick: nickAvatar ? null : nick ?? null, plain: plain ?? null };
}

async function publish(config, events) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  try {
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
  const picked = pickMembers(members);
  const keys = [];
  const events = [];
  for (const [label, member] of [["nickname-and-guild-avatar", picked.nickAvatar], ["nickname", picked.nick], ["no-nickname-no-guild-avatar", picked.plain]]) {
    if (!member) { console.log("PROFILE_WITNESS_NOTE case " + label + " has no member in this guild"); continue; }
    const userId = String(member.user.id);
    const expected = expectedProfile(config, userId, member);
    const marker = "zdb-profile-" + randomUUID();
    const key = discordMessageKey(config, userId);
    keys.push(key);
    events.push(discordProfileEvent(key, expected.name, expected.avatarUrl), bridgedMessageEvent(key, root, marker, expected.name, expected.avatarUrl));
    cases.push({ label, marker, expected });
  }
  assert.ok(cases.some(function(item) { return item.label.startsWith("nickname"); }), "no member with a server nickname in this guild to witness");
  assert.ok(await publish(config, events) > 0, "no relay accepted the member witness events");
  try {
    await sleep(8000);
    const join = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
    const open = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return x.getAttribute('title')==='warez-and-wonders'});if(!a)return 'missing channel';a.click();return 'clicked'})()";
    const result = await playwriter(["url=https://anentrypoint.github.io/zellous/nostr-chat/", "wait=9000", join, "wait=6000", open, "wait=9000"].join(nl), ["wait=500", ...cases.map(function(item) { return probeStep(item.marker); })].join(nl));
    const rows = result.secondEvalValues.slice(-cases.length).map(function(value) { return JSON.parse(value); });
    const failures = [];
    cases.forEach(function(item, index) {
      try { assertProfileRow(rows[index], item.expected, item.marker); console.log("PROFILE_WITNESS_CASE_PASS " + item.label + " name=" + item.expected.name + " avatar=" + item.expected.avatarUrl); }
      catch (error) { failures.push(item.label + ": " + error.message + " row=" + JSON.stringify(rows[index])); }
    });
    assert.equal(findSecretPattern(JSON.stringify({ cases, rows })), null, "secret value in output");
    assert.equal(failures.length, 0, failures.join(" || "));
    console.log("PROFILE_WITNESS_PASS cases=" + String(cases.length));
  } finally {
    await rest("DELETE", "/channels/" + channelId + "/messages/" + created.id).catch(function() {});
    const deletions = events.filter(function(event) { return event.kind === 42; }).map(function(event, index) { return finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [["e", event.id]], content: "witness cleanup" }, keys[index]); });
    if (deletions.length) await publish(config, deletions).catch(function() {});
  }
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
