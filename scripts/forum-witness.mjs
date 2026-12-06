import { acquireRelayBudget } from "../dist/relay-budget.js";
import { friendlyGuestName } from "../dist/live/names.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { finalizeEvent } from "nostr-tools/pure";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { discordMessageKey, visibleDiscordContent } from "../dist/live/source.js";
import { channelRoot } from "../dist/live/source.js";
import { findSecretPattern } from "../dist/redaction.js";
import { hintFromMember, profileFromParts } from "../dist/live/profile.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
import { playwriter } from "./playwriter.mjs";
import { retireBrowserPosts } from "./lib/ui-retire.mjs";
import { anchorExists, APP_READY, loadFactor, pageGuardMs, until, waitFor, stated } from "./lib/wait.mjs";

const nl = String.fromCharCode(10);
const forumName = "forum-discussion";

export function assertForumResult(result) {
  const a = result.discordToZellous;
  const b = result.zellousToDiscord;
  assert.ok(a && b, "forum result missing");
  assert.equal(a.postEvents, 1, "Discord forum post missing or duplicated on Zellous");
  assert.equal(a.replyEvents, 1, "Discord forum reply missing or duplicated on Zellous");
  assert.equal(a.clientListed, true, "Discord forum post is not listed in the live Zellous forum view");
  assert.ok(String(a.clientRowText).includes(a.username), "Zellous forum row does not show the Discord username " + a.username);
  assert.equal(a.clientReplyShown, true, "Discord forum reply is not shown in the live Zellous post");
  assert.ok(String(a.clientReplyText).includes(a.username), "Zellous reply does not show the Discord username " + a.username);
  assert.equal(b.threads, 1, "Zellous forum post missing or duplicated in the Discord forum");
  assert.equal(b.starterContent, "[" + b.expectedUsername + "] " + b.body, "Discord forum post lacks the visible Zellous username");
  assert.equal(b.replyMessages, 1, "Zellous forum reply missing or duplicated in the Discord thread");
  assert.equal(b.replyContent, "[" + b.expectedUsername + "] " + b.reply, "Discord forum reply lacks the visible Zellous username");
  assert.equal(b.relayPostEvents, 1, "Zellous forum post echoed back to Zellous");
  assert.equal(b.relayReplyEvents, 1, "Zellous forum reply echoed back to Zellous");
  assert.equal(findSecretPattern(JSON.stringify(result)), null, "secret value in forum output");
}

function selfTest() {
  const base = { discordToZellous: { postEvents: 1, replyEvents: 1, clientListed: true, username: "ear", clientRowText: "t | ear", clientReplyShown: true, clientReplyText: "ear r" }, zellousToDiscord: { threads: 1, expectedUsername: "npub1abc...wxyz", body: "b", starterContent: "[npub1abc...wxyz] b", replyMessages: 1, reply: "r", replyContent: "[npub1abc...wxyz] r", relayPostEvents: 1, relayReplyEvents: 1 } };
  assertForumResult(base);
  const patch = function(side, fields) { return { ...base, [side]: { ...base[side], ...fields } }; };
  const cases = [
    [patch("discordToZellous", { postEvents: 0 }), "missing Zellous post did not fail"],
    [patch("discordToZellous", { postEvents: 2 }), "duplicate Zellous post did not fail"],
    [patch("discordToZellous", { replyEvents: 0 }), "missing Zellous reply did not fail"],
    [patch("discordToZellous", { replyEvents: 2 }), "duplicate Zellous reply did not fail"],
    [patch("discordToZellous", { clientListed: false }), "unlisted forum post did not fail"],
    [patch("discordToZellous", { clientRowText: "t | bridge" }), "wrong forum row author did not fail"],
    [patch("discordToZellous", { clientReplyShown: false }), "missing client reply did not fail"],
    [patch("discordToZellous", { clientReplyText: "bridge r" }), "wrong client reply author did not fail"],
    [patch("zellousToDiscord", { threads: 0 }), "missing Discord thread did not fail"],
    [patch("zellousToDiscord", { threads: 2 }), "duplicate Discord thread did not fail"],
    [patch("zellousToDiscord", { starterContent: "b" }), "bare Discord starter did not fail"],
    [patch("zellousToDiscord", { replyMessages: 0 }), "missing Discord reply did not fail"],
    [patch("zellousToDiscord", { replyMessages: 2 }), "duplicate Discord reply did not fail"],
    [patch("zellousToDiscord", { replyContent: "r" }), "bare Discord reply did not fail"],
    [patch("zellousToDiscord", { relayPostEvents: 2 }), "echoed Zellous post did not fail"],
    [patch("zellousToDiscord", { relayReplyEvents: 2 }), "echoed Zellous reply did not fail"],
    [{ ...base, discordToZellous: undefined }, "missing result did not fail"]
  ];
  for (const [value, label] of cases) {
    let threw = false;
    try { assertForumResult(value); } catch { threw = true; }
    assert.ok(threw, label);
  }
  console.log("FORUM_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

async function relayEvents(config, filter) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: false });
  const timeout = new Promise(function(resolve) { setTimeout(function() { resolve([]); }, 10000); });
  try {
    const events = await Promise.race([pool.querySync(config.nostrRelays, filter, { maxWait: 8000 }), timeout]);
    return [...new Map(events.map(function(event) { return [event.id, event]; })).values()];
  } finally { pool.destroy(); }
}

async function main() {
  const config = loadConfigFromEnvFile();
  const rest = createDiscordRequest(config);
  const serverId = resolveServerId(config, ownerHex(config));
  const channels = await rest("GET", "/guilds/" + config.discordGuildId + "/channels");
  const forum = channels.find(function(channel) { return channel.type === 15 && channel.name === forumName; });
  assert.ok(forum, "Discord forum channel missing");
  const root = channelRoot(serverId, String(forum.id));
  const tag = randomUUID().slice(0, 8);
  const dTitle = "zdb-forum-d-" + tag;
  const dReply = "zdb-forum-d-reply-" + tag;
  const zTitle = "zdb-forum-z-" + tag;
  const zBody = "zdb-forum-z-body-" + tag;
  const zReply = "zdb-forum-z-reply-" + tag;
  const created = await rest("POST", "/channels/" + forum.id + "/threads", { name: dTitle, message: { content: "zdb-forum-d-body-" + tag, allowed_mentions: { parse: [] } } });
  const botUser = await rest("GET", "/users/@me");
  const botMember = await rest("GET", "/guilds/" + config.discordGuildId + "/members/" + String(botUser.id));
  const dUsername = profileFromParts(config.discordGuildId, String(botUser.id), hintFromMember(botMember)).name;
  await rest("POST", "/channels/" + created.id + "/messages", { content: dReply, allowed_mentions: { parse: [] } });
  const cleanup = { threads: [created.id], deleteEvents: [] };
  try {
    let posts = [];
    let replies = [];
    await waitFor("Discord forum post and reply on the relays", 15000, async function() {
      posts = (await relayEvents(config, { kinds: [11], "#e": [root], since: Math.floor(Date.now() / 1000) - 900 })).filter(function(event) { return (event.tags.find(function(item) { return item[0] === "title"; }) || [])[1] === dTitle; });
      if (posts.length > 0) replies = (await relayEvents(config, { kinds: [1111], "#e": [posts[0].id] })).filter(function(event) { return event.content === dReply; });
      return posts.length > 0 && replies.length > 0;
    }, { intervalMs: 2000 });
    cleanup.deleteEvents.push(...posts.map(function(event) { return { id: event.id, key: discordMessageKey(config, botUser.id) }; }), ...replies.map(function(event) { return { id: event.id, key: discordMessageKey(config, botUser.id) }; }));
    const openForum = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return String(x.getAttribute('title')).split(': published by the bridge')[0]===" + JSON.stringify(forumName) + "});if(!a)return 'missing forum';a.click();return 'clicked'})()";
    const rowProbe = "eval=(function(){var t=" + JSON.stringify(dTitle) + ";var el=Array.from(document.querySelectorAll('.cm-forum *')).filter(function(e){return e.children.length===0&&String(e.textContent||'').trim()===t})[0];if(!el)return JSON.stringify({listed:false,text:''});var row=el;for(var i=0;i<4&&row.parentElement;i+=1){row=row.parentElement;if(String(row.innerText||'').length>t.length+3)break}return JSON.stringify({listed:true,text:String(row.innerText||'').replace(/\\n+/g,' | ').slice(0,300)})})()";
    const replyProbe = "eval=(async function(){/*zdbGuard=" + String(pageGuardMs(12000)) + "*/var id=" + JSON.stringify(posts[0].id) + ";var r=" + JSON.stringify(dReply) + ";var f=window.nostrForum;var c=window.__zellous.chat;var from=Date.now();var pause=function(){return new Promise(function(x){setTimeout(x,500)})};var hit=null,list=[],name='',seen=0,asked=0;for(;;){if(!asked||(Date.now()-asked>=8000&&!((f.replies&&f.replies.get(id))||[]).length)){try{await f.loadReplies(id)}catch(e){}asked=Date.now()}list=(f.repliesFor?f.repliesFor(id):[])||[];hit=list.filter(function(e){return String(e.content||'')===r})[0];if(hit){try{name=String(c.resolveProfile(hit.author)||'')}catch(e){}if(name&&!/^npub/.test(name))break;if(!seen)seen=Date.now();if((hit.tags||[]).some(function(t){return t[0]==='t'&&String(t[1]).indexOf('zdb-user:')===0})&&Date.now()-seen>=" + String(Math.round(4000 * loadFactor())) + ")break}if(Date.now()-from>=" + String(pageGuardMs(12000)) + ")break;await pause()}if(!hit)return JSON.stringify({shown:false,text:'replies='+list.length});if(!name||/^npub/.test(name)){var tag=(hit.tags||[]).filter(function(t){return t[0]==='t'&&String(t[1]).indexOf('zdb-user:')===0})[0];if(tag)name=decodeURIComponent(String(tag[1]).slice(9))}return JSON.stringify({shown:true,text:r+' | '+name})})()";
    const create = "eval=(async function(){/*zdbPost*/var s=window.__zellous.state;var ch=s.currentChannelId;var sid=s.currentServerId;window.__zdbForum={};var post=await window.nostrForum.createPost(ch,sid," + JSON.stringify(zTitle) + "," + JSON.stringify(zBody) + ");var reply=await window.nostrForum.reply(post.id,post.pubkey," + JSON.stringify(zReply) + ");window.__zdbForum={post:post.id,reply:reply.id,pubkey:post.pubkey};/*zdbGuard=" + String(pageGuardMs(10000)) + "*/var ww=window.__zellous.wireweave;var held={};ww.pool.subscribe('zdb-forum-own',[{ids:[post.id,reply.id]}],function(e){held[e.id]=true});var from=Date.now();while(!(held[post.id]&&held[reply.id])){if(Date.now()-from>=" + String(pageGuardMs(10000)) + ")throw new Error('the relays never served the forum post and reply back');await new Promise(function(x){setTimeout(x,250)})}return JSON.stringify(window.__zdbForum)})()";
    const sidJoin = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
    const clear = "eval=(async function(){localStorage.removeItem('zn_servers');localStorage.removeItem('zn_lastServer');var urls=performance.getEntriesByType('resource').map(function(e){return e.name}).filter(function(u){return u.indexOf('anentrypoint.github.io')>=0&&/\\.(js|css|html)(\\?|$)/.test(u)});await Promise.all(urls.map(function(u){return fetch(u,{cache:'reload'}).catch(function(){return null})}));return 'fresh visitor'})()";
    const listed = until("forum post listed with its author", "(function(){var r=JSON.parse(" + rowProbe.slice(5) + ");return r.listed&&r.text.indexOf(" + JSON.stringify(dUsername) + ")>=0})()", 12000, { soft: true, state: "view" });
    const browser = await playwriter([clear, "url=https://anentrypoint.github.io/zellous/nostr-chat/", until("app ready", APP_READY, 9000), stated("server", sidJoin), until("forum listed", anchorExists(forumName), 8000, { state: "server" })].join(nl), [stated("view", openForum), listed, rowProbe, replyProbe].join(nl), create);
    const made = JSON.parse(browser.evalValuesByBody[2][0]);
    cleanup.browser = made;
    const mirroredThreads = async function() {
      const active = await rest("GET", "/guilds/" + config.discordGuildId + "/threads/active");
      return active.threads.filter(function(thread) { return thread.parent_id === String(forum.id) && thread.name === zTitle; });
    };
    const replyIn = async function(threadId) {
      return (await rest("GET", "/channels/" + threadId + "/messages?limit=20")).filter(function(message) { return String(message.content).includes(zReply); });
    };
    await waitFor("Zellous forum post and reply in Discord", 30000, async function() {
      const found = await mirroredThreads();
      return found.length > 0 && (await replyIn(found[0].id)).length > 0;
    }, { intervalMs: 3000 }).catch(function(error) { console.log("FORUM_WITNESS_NOTE " + error.message); });
    await sleep(Math.round(6000 * loadFactor()));
    const threadsNow = await mirroredThreads();
    const relayPosts = (await relayEvents(config, { kinds: [11], "#e": [root], since: Math.floor(Date.now() / 1000) - 900 })).filter(function(event) { return (event.tags.find(function(item) { return item[0] === "title"; }) || [])[1] === zTitle; });
    const relayReplies = relayPosts.length > 0 ? (await relayEvents(config, { kinds: [1111], "#e": [relayPosts[0].id] })).filter(function(event) { return event.content === zReply; }) : [];
    const discordResult = { threads: threadsNow, relayPosts: relayPosts.length, relayReplies: relayReplies.length };
    const threads = discordResult.threads;
    const row = JSON.parse(browser.evalValuesByBody[1].at(-2));
    const replyShown = JSON.parse(browser.evalValuesByBody[1].at(-1));
    cleanup.threads.push(...threads.map(function(thread) { return thread.id; }));
    let starterContent = "";
    let replyMessages = [];
    if (threads.length > 0) {
      const messages = await rest("GET", "/channels/" + threads[0].id + "/messages?limit=20");
      starterContent = String((messages.find(function(message) { return message.id === threads[0].id; }) || {}).content ?? "");
      replyMessages = await replyIn(threads[0].id);
    }
    const result = {
      discordToZellous: { threadId: created.id, title: dTitle, username: dUsername, postEvents: posts.length, replyEvents: replies.length, clientListed: row.listed, clientRowText: row.text, clientReplyShown: replyShown.shown, clientReplyText: replyShown.text },
      zellousToDiscord: { eventId: made.post, expectedUsername: friendlyGuestName(made.pubkey), body: zBody, reply: zReply, threads: threads.length, starterContent, replyMessages: replyMessages.length, replyContent: String((replyMessages[0] || {}).content ?? ""), relayPostEvents: discordResult.relayPosts, relayReplyEvents: discordResult.relayReplies }
    };
    console.log("FORUM_WITNESS_RESULT " + JSON.stringify(result));
    assertForumResult(result);
    console.log("FORUM_WITNESS_PASS discordToZellous=" + created.id + " zellousToDiscord=" + (threads[0] || {}).id + " username=" + dUsername + " zellousUser=" + result.zellousToDiscord.expectedUsername);
  } finally {
    if (cleanup.browser) await retireBrowserPosts(cleanup.browser.pubkey, [cleanup.browser.post, cleanup.browser.reply]).catch(function(error) { console.log("FORUM_WITNESS_CLEANUP_FAILED " + error.message); process.exitCode = 1; });
    for (const id of cleanup.threads) await rest("DELETE", "/channels/" + id).catch(function() {});
    for (const item of cleanup.deleteEvents) {
      useWebSocketImplementation(globalThis.WebSocket);
      const pool = new SimplePool({ enableReconnect: false });
      await acquireRelayBudget(config, 1);
      try { await Promise.race([Promise.allSettled(pool.publish(config.nostrRelays, finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [["e", item.id]], content: "" }, item.key))), sleep(8000)]); } finally { pool.destroy(); }
    }
  }
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
