import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { hintFromMember, profileFromParts } from "../dist/live/profile.js";
import { findSecretPattern } from "../dist/redaction.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
import { playwriter } from "./playwriter.mjs";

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
  console.log("PROFILE_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

async function main() {
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const serverId = resolveServerId(config, ownerHex(config));
  const marker = "zdb-profile-" + randomUUID();
  const created = await rest("POST", "/channels/" + channelId + "/messages", { content: marker, allowed_mentions: { parse: [] } });
  const userId = String(created.author.id);
  const member = await rest("GET", "/guilds/" + config.discordGuildId + "/members/" + userId);
  const expected = expectedProfile(config, userId, member);
  try {
    await sleep(8000);
    const join = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
    const open = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return x.getAttribute('title')==='warez-and-wonders'});if(!a)return 'missing channel';a.click();return 'clicked'})()";
    const probe = "eval=(function(){var m=" + JSON.stringify(marker) + ";var els=Array.from(document.querySelectorAll('*')).filter(function(e){return e.children.length===0&&String(e.textContent||'').indexOf(m)>=0});var el=els[0];if(!el)return JSON.stringify({text:'',images:[]});var row=el;for(var i=0;i<8&&row.parentElement;i+=1){row=row.parentElement;if(row.querySelector('img'))break}return JSON.stringify({text:String(row.innerText||'').replace(/\\n+/g,' | ').slice(0,300),images:Array.from(row.querySelectorAll('img')).map(function(img){return String(img.getAttribute('src')||'')})})})()";
    const result = await playwriter(["url=https://anentrypoint.github.io/zellous/nostr-chat/", "wait=9000", join, "wait=6000", open, "wait=9000"].join(nl), ["wait=500", probe].join(nl));
    const row = JSON.parse(result.secondEvalValues.at(-1));
    const output = JSON.stringify({ expected, row });
    assert.equal(findSecretPattern(output), null, "secret value in output");
    assertProfileRow(row, expected, marker);
    console.log("PROFILE_WITNESS_PASS name=" + expected.name + " avatar=" + expected.avatarUrl);
  } finally { await rest("DELETE", "/channels/" + channelId + "/messages/" + created.id).catch(function() {}); }
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
