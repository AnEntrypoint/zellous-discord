import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeEvent } from "nostr-tools/pure";
import { discordRequestWithToken } from "../dist/discord-rest.js";
import { forumRoots } from "../dist/forum/events.js";
import { publicKeyHex } from "../dist/identity.js";
import { channelRoot, discordMessageKey } from "../dist/live/source.js";
import { channelHash } from "../dist/nostr.js";
import { listContext } from "./lib/hidden-list.mjs";
import { publishEach, queryEach } from "./lib/relay-each.mjs";

const apply = process.argv.includes("--apply");

async function main() {
  const context = await listContext();
  const { config, serverId, hidden } = context;
  const relays = config.nostrRelays;
  const token = config.discordToken.reveal();
  const call = function(path) { return discordRequestWithToken(token, "GET", path); };
  const map = JSON.parse(readFileSync(join(config.bridgeStateDir, "forum-map.json"), "utf8"));
  const threads = Object.values(map.threads).filter(function(thread) { return hidden.ids.has(thread.forumId); });
  const roots = [...hidden.ids].flatMap(function(id) { return [channelRoot(serverId, id), channelHash(serverId, id), ...forumRoots(serverId, [id]).keys()]; });
  const postIds = threads.map(function(thread) { return thread.postId; });
  const filters = [{ kinds: [11, 42, 1111, 7], "#e": [...new Set(roots)], limit: 500 }];
  if (postIds.length > 0) filters.push({ ids: postIds }, { kinds: [1111, 7], "#e": postIds, limit: 500 }, { kinds: [1111], "#E": postIds, limit: 500 });
  const before = await queryEach(relays, filters);
  const wanted = new Map();
  for (const thread of threads) {
    const starter = await call("/channels/" + thread.threadId + "/messages/" + thread.threadId).catch(function() { return null; });
    const messages = [];
    for (let before = ""; ;) {
      const page = await call("/channels/" + thread.threadId + "/messages?limit=100" + (before ? "&before=" + before : ""));
      messages.push(...page);
      if (page.length < 100) break;
      before = page.at(-1).id;
    }
    console.log("HIDDEN_RETRACT_THREAD post=" + thread.postId.slice(0, 8) + " discordMessages=" + messages.length + " mirroredReplies=" + messages.filter(function(message) { return map.replies?.[message.id]; }).length);
    const key = starter ? discordMessageKey(config, starter.author.id) : null;
    if (!key || publicKeyHex(key) !== thread.postPubkey) { console.log("HIDDEN_RETRACT_NO_KEY post=" + thread.postId.slice(0, 8)); continue; }
    wanted.set(thread.postId, { key, kind: 11 });
    for (const message of messages) {
      const replyId = map.replies?.[message.id];
      if (replyId) wanted.set(replyId, { key: discordMessageKey(config, message.author.id), kind: 1111 });
    }
  }
  const found = new Map(Object.values(before).flat().map(function(event) { return [event.id, event]; }));
  const foreign = [...found.values()].filter(function(event) { return !wanted.has(event.id); });
  console.log("HIDDEN_RETRACT_PLAN threads=" + threads.length + " events=" + wanted.size + " posts=" + [...wanted].filter(function(entry) { return entry[1].kind === 11; }).map(function(entry) { return entry[0].slice(0, 8); }).join(",") + " replies=" + [...wanted.values()].filter(function(entry) { return entry.kind === 1111; }).length + " servedNow=" + found.size + " servedAndNotRetractable=" + foreign.map(function(event) { return event.kind + ":" + event.id.slice(0, 8); }).join(","));
  for (const relay of relays) console.log("HIDDEN_RETRACT_BEFORE " + relay + " serves=" + before[relay].length);
  if (!apply) { console.log("HIDDEN_RETRACT_DRY_RUN nothing was published; add --apply"); return; }
  const byAuthor = new Map();
  for (const [id, entry] of wanted) {
    const author = publicKeyHex(entry.key);
    if (!byAuthor.has(author)) byAuthor.set(author, { key: entry.key, events: [] });
    byAuthor.get(author).events.push({ id, kind: entry.kind });
  }
  const report = { at: new Date().toISOString(), events: [...wanted.keys()], deletions: [] };
  for (const { key, events } of byAuthor.values()) {
    const tags = [...events.map(function(event) { return ["e", event.id]; }), ...[...new Set(events.map(function(event) { return String(event.kind); }))].map(function(kind) { return ["k", kind]; })];
    const deletion = finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags, content: "withdrawn" }, key);
    const answers = await publishEach(config, relays, deletion);
    report.deletions.push({ id: deletion.id, targets: events.map(function(event) { return event.id; }), answers });
    for (const [relay, answer] of Object.entries(answers)) console.log("HIDDEN_RETRACT_DELETE targets=" + events.map(function(event) { return event.id.slice(0, 8); }).join(",") + " " + relay + " " + answer);
  }
  const ids = [...wanted.keys()];
  const after = await queryEach(relays, [{ ids }, { kinds: [5], ids: report.deletions.map(function(item) { return item.id; }) }]);
  report.after = {};
  for (const relay of relays) {
    report.after[relay] = { contentServed: after[relay].filter(function(event) { return event.kind !== 5; }).map(function(event) { return event.id.slice(0, 8); }), deletionsServed: after[relay].filter(function(event) { return event.kind === 5; }).length };
    console.log("HIDDEN_RETRACT_AFTER " + relay + " " + JSON.stringify(report.after[relay]));
  }
  writeFileSync(join(config.bridgeStateDir, "hidden-retraction.json"), JSON.stringify(report), { mode: 0o600 });
  console.log("HIDDEN_RETRACT_DONE");
}

await main();
