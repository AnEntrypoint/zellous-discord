import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const MARKER = /(?:^|\] |: )zdb(?:test|-(?:ui-warez|ui-inference|discord|zellous|attr|profile|tags|name|dump|channel|chaos))-[a-z-]*[0-9a-f]{4}/;
const UPLOAD = /^https:\/\/cdn\.discordapp\.com\/attachments\/\S*\/zdbtest-[0-9a-f]{8}\S*$/;
const CHANNEL_NAMES = ["inference", "warez-and-wonders"];

export function isTestPost(content) {
  const text = String(content).trim();
  return MARKER.test(text) || UPLOAD.test(text);
}

if (process.argv.includes("--self-test")) {
  for (const yes of ["zdbtest-13964103 reply", "[npub1hw0...xjrx] zdb-name-profile-name-4b2a", "zdb-ui-warez-d0995ba4-2307", "https://cdn.discordapp.com/attachments/1/2/zdbtest-aedf0a81.png?ex=1"]) assert.ok(isTestPost(yes), yes);
  for (const no of ["hello", "the zdb bridge is great", "what does zdb-attr mean", "https://cdn.discordapp.com/attachments/1/2/cat.png", "I saw zdbtest-13964103 earlier"]) assert.ok(!isTestPost(no), no);
  console.log("TEST_POSTS_CLEANUP_SELF_TEST_PASS");
  process.exit(0);
}

const apply = process.argv.includes("--apply");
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
const signers = new Map([bridgeSecretKey(config), discordMessageKey(config, bot.id)].map((key) => [getPublicKey(key), key]));
const guildChannels = await rest("GET", "/guilds/" + config.discordGuildId + "/channels");
const CHANNELS = guildChannels.filter((channel) => channel.type === 0 && CHANNEL_NAMES.includes(channel.name)).map((channel) => channel.id);
assert.equal(CHANNELS.length, CHANNEL_NAMES.length, "the test channels are missing or duplicated");
const found = [];
for (const channel of CHANNELS) {
  const events = (await pool.querySync(config.nostrRelays, { kinds: [42], "#e": [channelRoot(serverId, channel)], limit: 500 }, { maxWait: 8000 })).filter((event) => verifyEvent(event) && isTestPost(event.content));
  const removed = new Set();
  for (let at = 0; at < events.length; at += 50) {
    const batch = events.slice(at, at + 50);
    for (const removal of await pool.querySync(config.nostrRelays, { kinds: [5], "#e": batch.map((event) => event.id), limit: 500 }, { maxWait: 8000 })) {
      for (const tag of removal.tags) if (tag[0] === "e" && batch.some((event) => event.id === tag[1] && event.pubkey === removal.pubkey)) removed.add(tag[1]);
    }
  }
  found.push(...events.filter((event) => !removed.has(event.id)));
}
const messages = [];
for (const channel of CHANNELS) {
  let before = "";
  for (let page = 0; page < 5; page += 1) {
    const batch = await rest("GET", "/channels/" + channel + "/messages?limit=100" + (before ? "&before=" + before : ""));
    messages.push(...batch.filter((item) => (item.author.id === bot.id || item.webhook_id) && (isTestPost(item.content) || item.attachments.some((file) => /^zdbtest-[0-9a-f]{8}/.test(file.filename)))).map((item) => ({ channel, id: item.id, content: item.content })));
    if (batch.length < 100) break;
    before = batch.at(-1).id;
  }
}
const byAuthor = new Map();
for (const event of found) byAuthor.set(event.pubkey, [...(byAuthor.get(event.pubkey) ?? []), event]);
const browser = [...byAuthor].filter(([pubkey, events]) => !signers.has(pubkey) && events.every((event) => event.content.startsWith("zdb-ui-")));
const unsignable = [...byAuthor].filter(([pubkey]) => !signers.has(pubkey) && !browser.some(([other]) => other === pubkey));
const count = (list) => list.reduce((sum, [, events]) => sum + events.length, 0);
console.log("TEST_POSTS zellous=" + found.length + " signable=" + count([...byAuthor].filter(([pubkey]) => signers.has(pubkey))) + " browser=" + count(browser) + " unsignable=" + count(unsignable) + " discord=" + messages.length);
if (!apply) {
  console.log("TEST_POSTS_DRY_RUN nothing was removed; add --apply to remove them");
  process.exit(0);
}
writeFileSync(join(config.bridgeStateDir, "test-posts-backup.json"), JSON.stringify({ at: new Date().toISOString(), events: found, messages }), { mode: 0o600 });
for (const [pubkey, events] of byAuthor) {
  if (!signers.has(pubkey)) continue;
  for (let at = 0; at < events.length; at += 40) {
    await acquireRelayBudget(config, 1);
    const removal = finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: events.slice(at, at + 40).map((event) => ["e", event.id]), content: "test post removed" }, signers.get(pubkey));
    const outcomes = await Promise.allSettled(pool.publish(config.nostrRelays, removal));
    assert.ok(outcomes.some((outcome) => outcome.status === "fulfilled"), "no relay accepted a removal");
  }
}
for (const [pubkey, events] of browser) await retireBrowserPosts(pubkey, events.map((event) => event.id));
for (const item of messages) { await rest("DELETE", "/channels/" + item.channel + "/messages/" + item.id).catch(() => undefined); await sleep(1200); }
console.log("TEST_POSTS_REMOVED backup in data/test-posts-backup.json");
process.exit(0);
