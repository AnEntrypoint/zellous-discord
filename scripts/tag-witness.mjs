import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { LIVE_WIREWEAVE_PIN, loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { hintFromMember, profileFromParts } from "../dist/live/profile.js";
import { channelRoot, discordMessagePubkey } from "../dist/live/source.js";
import { findSecretPattern } from "../dist/redaction.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
import { testChannelId } from "./lib/test-channel.mjs";

const channelId = testChannelId();
const raw = "https://raw.githubusercontent.com/AnEntrypoint/wireweave/";

export function clientContract(chatSource, accountSource) {
  const bridge = (chatSource.match(/const BRIDGE_TAG = '([^']+)'/) || [])[1];
  const prefix = (chatSource.match(/const BRIDGE_USER_PREFIX = '([^']+)'/) || [])[1];
  const nameTag = (chatSource.match(/tagged\('(zdb-name)'\)/) || [])[1];
  const avatarTag = (chatSource.match(/tagged\('(zdb-avatar)'\)/) || [])[1];
  const imageRe = (accountSource.match(/const IMAGE_URL_RE = \/(.+)\/([a-z]*);/) || []);
  assert.ok(bridge && prefix && nameTag && avatarTag, "client tag names not found in wireweave chat.js");
  assert.ok(imageRe[1], "client image url rule not found in wireweave account.js");
  return { bridge, prefix, nameTag, avatarTag, imageUrl: new RegExp(imageRe[1], imageRe[2]) };
}

export function assertBridgedTags(event, contract, expected) {
  const tags = event.tags || [];
  const find = function(key, value) { return tags.find(function(tag) { return tag[0] === key && (value === undefined || tag[1] === value); }); };
  assert.equal(event.kind, 42, "not a kind 42 event");
  assert.ok(find("t", contract.bridge), "missing bridge tag " + contract.bridge);
  const name = find(contract.nameTag);
  assert.ok(name, "missing " + contract.nameTag + " tag");
  assert.equal(name[1], expected.name, contract.nameTag + " is not the server display name");
  const avatar = find(contract.avatarTag);
  assert.ok(avatar, "missing " + contract.avatarTag + " tag");
  assert.equal(avatar[1], expected.avatarUrl, contract.avatarTag + " is not the Discord server avatar");
  assert.ok(contract.imageUrl.test(avatar[1]), "the client would drop this avatar url");
  assert.ok(find("t", contract.prefix + encodeURIComponent(expected.name)), "missing legacy attribution tag");
}

function selfTest() {
  const contract = clientContract("const BRIDGE_TAG = 'zdb-bridge';\nconst BRIDGE_USER_PREFIX = 'zdb-user:';\nlet name = tagged('zdb-name'); const p = tagged('zdb-avatar');", "const IMAGE_URL_RE = /^(https:\\/\\/[^\\s]{3,1900})$/i;");
  const expected = { name: "Nick", avatarUrl: "https://cdn.discordapp.com/avatars/1/a.png?size=128" };
  const good = { kind: 42, tags: [["t", "zdb-bridge"], ["zdb-name", "Nick"], ["zdb-avatar", expected.avatarUrl], ["t", "zdb-user:Nick"]] };
  assertBridgedTags(good, contract, expected);
  const cases = [
    [{ ...good, tags: good.tags.filter(function(tag) { return tag[0] !== "zdb-name"; }) }, "missing zdb-name"],
    [{ ...good, tags: good.tags.filter(function(tag) { return tag[0] !== "zdb-avatar"; }) }, "missing zdb-avatar"],
    [{ ...good, tags: good.tags.map(function(tag) { return tag[0] === "zdb-name" ? ["zdb-name", "user"] : tag; }) }, "raw username"],
    [{ ...good, tags: good.tags.map(function(tag) { return tag[0] === "zdb-avatar" ? ["zdb-avatar", "http://x/a.png"] : tag; }) }, "http avatar"],
    [{ ...good, kind: 1 }, "wrong kind"]
  ];
  for (const [event, label] of cases) {
    let threw = false;
    try { assertBridgedTags(event, contract, expected); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  console.log("TAG_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

async function holders(config, root, marker) {
  useWebSocketImplementation(globalThis.WebSocket);
  const found = [];
  for (const relay of config.nostrRelays) {
    const pool = new SimplePool({ enableReconnect: false });
    try {
      const events = await Promise.race([pool.querySync([relay], { kinds: [42], "#e": [root], since: Math.floor(Date.now() / 1000) - 600, limit: 100 }, { maxWait: 8000 }), sleep(10000).then(function() { return []; })]);
      const event = events.find(function(item) { return item.content === marker; });
      if (event) found.push({ relay, event });
    } catch { found.length += 0; } finally { pool.destroy(); }
  }
  return found;
}

async function main() {
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const root = channelRoot(resolveServerId(config, ownerHex(config)), channelId);
  const [chat, account] = await Promise.all(["chat.js", "account.js"].map(async function(file) {
    const response = await fetch(raw + LIVE_WIREWEAVE_PIN + "/src/" + file, { signal: AbortSignal.timeout(20000) });
    assert.ok(response.ok, "could not read wireweave " + file + " at the pinned commit");
    return await response.text();
  }));
  const contract = clientContract(chat, account);
  const marker = "zdb-tags-" + randomUUID();
  const created = await rest("POST", "/channels/" + channelId + "/messages", { content: marker, allowed_mentions: { parse: [] } });
  try {
    const member = await rest("GET", "/guilds/" + config.discordGuildId + "/members/" + String(created.author.id));
    const expected = profileFromParts(config.discordGuildId, String(created.author.id), hintFromMember(member));
    await sleep(10000);
    const found = await holders(config, root, marker);
    assert.ok(found.length > 0, "no relay returned the bridged message");
    for (const item of found) assertBridgedTags(item.event, contract, expected);
    assert.equal(found[0].event.pubkey, discordMessagePubkey(config, String(created.author.id)), "event is not signed by the derived Discord author key");
    const evidence = { pin: LIVE_WIREWEAVE_PIN, clientTags: { bridge: contract.bridge, name: contract.nameTag, avatar: contract.avatarTag, legacyPrefix: contract.prefix }, eventId: found[0].event.id, pubkey: found[0].event.pubkey.slice(0, 8), relays: found.map(function(item) { return item.relay; }), tags: found[0].event.tags.filter(function(tag) { return tag[0] === "t" || tag[0].startsWith("zdb-"); }) };
    assert.equal(findSecretPattern(JSON.stringify(evidence)), null, "secret value in output");
    console.log("TAG_WITNESS_PASS " + JSON.stringify(evidence));
  } finally { await rest("DELETE", "/channels/" + channelId + "/messages/" + created.id).catch(function() {}); }
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
