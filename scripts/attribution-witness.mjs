import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { findSecretPattern } from "../dist/redaction.js";
import { hintFromMember, profileFromParts } from "../dist/live/profile.js";
import { createDiscordRequest } from "./discord-rest.mjs";
import { playwriter } from "./playwriter.mjs";

const nl = String.fromCharCode(10);
import { probeStep } from "./profile-probe.mjs";
import { anchorExists, stated, until } from "./lib/wait.mjs";
import { testChannelId } from "./lib/test-channel.mjs";
const channelId = testChannelId();

export function assertAttribution(row, username, marker) {
  assert.ok(String(row.text).includes(marker), "marker not shown in the live Zellous channel");
  assert.ok(String(row.text).includes(username), "Zellous row does not show the Discord username " + username + "; row=" + JSON.stringify({ text: String(row.text).slice(0, 160), author: String(row.author).slice(0, 80) }));
  assert.ok(!/\bbridge\b/i.test(String(row.author)) || String(row.author).includes(username), "Zellous row shows a generic bridge author");
}

function selfTest() {
  const marker = "zdb-attr-x";
  assertAttribution({ text: "alice 10:00 " + marker, author: "alice" }, "alice", marker);
  const cases = [
    [{ text: "bob 10:00 " + marker, author: "bob" }, "alice", "wrong username did not fail"],
    [{ text: "10:00 " + marker, author: "" }, "alice", "missing username did not fail"],
    [{ text: "alice 10:00", author: "alice" }, "alice", "missing marker did not fail"],
    [{ text: "bridge 10:00 " + marker, author: "bridge" }, "alice", "generic bridge author did not fail"]
  ];
  for (const [row, username, label] of cases) {
    let threw = false;
    try { assertAttribution(row, username, marker); } catch { threw = true; }
    assert.ok(threw, label);
  }
  console.log("ATTRIBUTION_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

async function main() {
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const serverId = resolveServerId(config, ownerHex(config));
  const marker = "zdb-attr-" + randomUUID();
  const created = await rest("POST", "/channels/" + channelId + "/messages", { content: marker, allowed_mentions: { parse: [] } });
  const member = await rest("GET", "/guilds/" + config.discordGuildId + "/members/" + String(created.author.id));
  const username = profileFromParts(config.discordGuildId, String(created.author.id), hintFromMember(member)).name;
  assert.ok(username, "Discord author username missing");
  try {
    const join = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
    const open = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return String(x.getAttribute('title')).split(': published by the bridge')[0]==='warez-and-wonders'});if(!a)return 'missing channel';a.click();return 'clicked'})()";
    const probe = probeStep(marker);
    const shown = until("attributed row", "String(" + probe.slice(5) + ").indexOf(" + JSON.stringify(username) + ")>=0", 20000, { soft: true, state: "view" });
    const result = await playwriter([stated("server", join), until("channel listed", anchorExists("warez-and-wonders"), 8000, { state: "server" }), stated("view", open), shown].join(nl), probe);
    const row = JSON.parse(result.secondEvalValues.at(-1));
    assertAttribution(row, username, marker);
    const output = JSON.stringify({ username, row });
    assert.equal(findSecretPattern(output), null, "secret value in output");
    console.log("ATTRIBUTION_PASS username=" + username + " row=" + row.text);
  } finally { await rest("DELETE", "/channels/" + channelId + "/messages/" + created.id).catch(function() {}); }
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
