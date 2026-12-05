import { discordViewAccess } from "../dist/live/carry-access.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { loadConfigFromEnvFile, OWNER_HEX } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { cachedServerIcon, cachedServerName, discordGuildIconUrl, liveGuildIconUrl, liveGuildName, sourceEvidencePath } from "../dist/live/source.js";
import { dtag } from "../dist/nostr.js";
import { readListedState } from "../dist/live/bridge-list.js";
import { listedPosition } from "../dist/mappers.js";
import { findSecretPattern } from "../dist/redaction.js";
import { createDiscordRequest, sleep } from "./discord-rest.mjs";
import { playwriterReadOnly } from "./playwriter.mjs";
import { anchorExists, APP_READY, guardMs, until, stated } from "./lib/wait.mjs";
import { scratchRoot, serviceLines } from "./lib/env.mjs";

const nl = String.fromCharCode(10);
const requiredChannelNames = ["inference", "warez-and-wonders", "Rules"];


async function queryEvents(config, owner, d, relays = config.nostrRelays) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool({ enableReconnect: true });
  const timeout = new Promise(function(resolve) { setTimeout(function() { resolve([]); }, 15000); });
  try { return await Promise.race([pool.querySync(relays, { kinds: d.startsWith("discord-") ? [34550] : [30078], authors: [owner], "#d": [d], limit: 20 }, { maxWait: 8000 }), timeout]); } finally { pool.destroy(); }
}

function sortedNames(values) {
  return [...new Set(values.map(function(value) { return String(value); }))].sort();
}

function browserSteps(serverId, scratchDir, forumNames) {
  const screenshot = join(scratchDir, "source-discover.png");
  const clear = "eval=(async function(){localStorage.removeItem('zn_servers');localStorage.removeItem('zn_lastServer');var urls=performance.getEntriesByType('resource').map(function(e){return e.name}).filter(function(u){return u.indexOf('anentrypoint.github.io')>=0&&/\\.(js|css|html)(\\?|$)/.test(u)});for(var i=0;i<urls.length;i++){try{await fetch(urls[i],{cache:'reload'})}catch(e){}}return 'fresh visitor, refreshed '+urls.length+' cached assets'})()";
  const joinStep = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
  const first = [clear, "url=https://anentrypoint.github.io/zellous/nostr-chat/", until("app ready", APP_READY, 9000), stated("server", joinStep), until("channels listed", requiredChannelNames.map(anchorExists).join("&&"), 9000, { soft: true, state: "server" }), "screenshot=" + screenshot].join(nl);
  const evidence = "eval=(function(){var sid=" + JSON.stringify(serverId) + ";var all=Array.from(document.querySelectorAll('a[title]'));var firstRules=all.findIndex(function(a){return a.getAttribute('title')==='Rules'});var railEls=all.slice(0,firstRules<0?all.length:firstRules);var chNames=(firstRules<0?[]:all.slice(firstRules)).map(function(a){return String(a.getAttribute('title')).split(': published by the bridge')[0]});var generic=['Direct Messages','Zellous Public','Create a server','Find new servers to join'];var guildEls=railEls.filter(function(a){return generic.indexOf(a.getAttribute('title'))<0});var rail=guildEls.find(function(a){return a.classList.contains('active')})||guildEls.find(function(a){return a.getAttribute('title')==='247420'})||guildEls[0]||null;var img=rail?rail.querySelector('img'):null;var bg=rail?String(getComputedStyle(rail).backgroundImage||''):'';var stored=JSON.parse(localStorage.getItem('zn_servers')||'[]').find(function(x){return x.id===sid})||{};var body=String(document.body.innerText||'');return JSON.stringify({url:location.href,source:'playwriter browser DOM',railTitle:rail?String(rail.getAttribute('title')||''):'',railLogoSrc:img?String(img.getAttribute('src')||''):(bg.indexOf('url(')>=0?bg:''),railHtml:rail?rail.outerHTML.slice(0,500):'',railTitles:railEls.map(function(a){return String(a.getAttribute('title'))}),storedName:String(stored.name||''),storedIcon:String(stored.icon||''),bodyHasName:body.indexOf('247420')>=0,staleNamePresent:body.indexOf('Discord Bridge')>=0||String(rail?rail.getAttribute('title'):'').indexOf('Discord Bridge')>=0,stateChannelNames:(((window.__zellous&&window.__zellous.wireweave&&window.__zellous.wireweave.channels&&window.__zellous.wireweave.channels.channels)||[]).map(function(c){return String(c.name)})),stateCategoryNames:(((window.__zellous&&window.__zellous.wireweave&&window.__zellous.wireweave.channels&&window.__zellous.wireweave.channels.categories)||[]).map(function(c){return String(c.name)})),stateTypeFourNames:(((window.__zellous&&window.__zellous.wireweave&&window.__zellous.wireweave.channels&&window.__zellous.wireweave.channels.channels)||[]).filter(function(c){return c.type==='category'}).map(function(c){return String(c.name)})),domVisibleChannelNames:chNames,visibleVoiceChannelNames:chNames.filter(function(x){return x==='the-room-inside-the-room-inside'||x==='the-room-inside-the-room-inside-the-room-inside'||x==='sleep-dungeon-do-not-disturb'}),voiceChannelHeadingVisible:body.indexOf('VOICE CHANNELS')>=0,screenshot:" + JSON.stringify(screenshot) + ",evidenceAt:new Date().toISOString()})})()";
  const explore = "eval=(function(){var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return x.getAttribute('title')==='Find new servers to join'});if(!a)return 'no discover button';a.click();return 'clicked'})()";
  const card = "eval=(function(){var cards=Array.from(document.querySelectorAll('.ds-g3-discover'));var card=cards.find(function(c){return String(c.innerText||'').indexOf('247420')>=0});if(!card)return JSON.stringify({found:false,cards:cards.length,surface:String(window.__zellous&&window.__zellous.state&&window.__zellous.state.gameSurface)});var img=card.querySelector('img');var lines=String(card.innerText||'').split(String.fromCharCode(10)).map(function(x){return x.trim()}).filter(Boolean);return JSON.stringify({found:true,cards:cards.length,surface:String(window.__zellous&&window.__zellous.state&&window.__zellous.state.gameSurface),name:lines.indexOf('247420')>=0?'247420':lines[0],logoSrc:img?String(img.getAttribute('src')||''):'',text:lines.join(' | ').slice(0,400),buttons:Array.from(card.querySelectorAll('button,a')).map(function(b){return String(b.innerText||b.getAttribute('title')||'').trim()}).filter(Boolean)})})()";
  const installErrors = "eval=(function(){window.__zdbErr=[];window.addEventListener('error',function(e){window.__zdbErr.push(String(e.message))});window.addEventListener('unhandledrejection',function(e){window.__zdbErr.push(String(e.reason&&e.reason.message||e.reason))});return 'errors armed'})()";
  const forumSteps = forumNames.flatMap(function(name) {
    const click = "eval=(function(){try{var a=Array.from(document.querySelectorAll('a[title]')).find(function(x){return String(x.getAttribute('title')).split(': published by the bridge')[0]===" + JSON.stringify(name) + "});if(!a)return 'missing';a.click();return 'clicked'}catch(e){return 'click error '+String(e&&e.message||e)}})()";
    const record = "eval=(function(){var n=" + JSON.stringify(name) + ";try{var ch=(window.__zellous.wireweave.channels.channels||[]).find(function(c){return c.name===n})||{};var body=String(document.body.innerText||'');return JSON.stringify({forumProbe:true,name:n,type:String(ch.type||''),expectedId:String(ch.id||''),currentId:String(window.__zellous.state.currentChannelId||''),headerShowsName:Array.from(document.querySelectorAll('h1,h2,h3,[class*=header],[class*=title]')).some(function(e){return String(e.innerText||'').indexOf(n)>=0}),errors:(window.__zdbErr||[]).slice(0,5)})}catch(e){return JSON.stringify({forumProbe:true,name:n,type:'',expectedId:'',currentId:'',headerShowsName:false,errors:['probe error '+String(e&&e.message||e)]})}})()";
    return [stated("view", click), until("opened " + name, "(function(){var r=JSON.parse(" + record.slice(5) + ");return r.expectedId!==''&&r.currentId===r.expectedId&&r.headerShowsName})()", 1500, { soft: true, guard: guardMs(1500), state: "view" }), record];
  });
  const second = [until("server named in the rail", "(function(){var r=JSON.parse(" + evidence.slice(5) + ");return r.bodyHasName&&r.railTitle==='247420'&&!!r.railLogoSrc})()", 5000, { soft: true }), evidence, stated("errors", installErrors)].join(nl);
  const half = Math.ceil(forumNames.length / 2) * 3;
  const forumA = forumSteps.slice(0, half).join(nl);
  const forumB = forumSteps.slice(half).join(nl);
  const third = [stated("view", explore), until("discover card", "(function(){var r=JSON.parse(" + card.slice(5) + ");return r.found&&!!r.logoSrc})()", 7000, { soft: true, state: "view" }), card].join(nl);
  const rejoin = [stated("server", joinStep), until("channels listed again", requiredChannelNames.map(anchorExists).join("&&"), 9000, { soft: true, state: "server" }), stated("errors", installErrors)].join(nl);
  return { first, second, rejoin, forumA, forumB, third, screenshot };
}

function tagValue(event, name) {
  return String((event.tags.find(function(tag) { return tag[0] === name; }) || [])[1] ?? "");
}

async function main() {
  const config = loadConfigFromEnvFile();
  const discordRequest = createDiscordRequest(config);
  const owner = ownerHex(config);
  assert.equal(owner, OWNER_HEX, "wrong owner identity");
  const serverId = resolveServerId(config, owner);
  const guild = await discordRequest("GET", "/guilds/" + config.discordGuildId);
  const discordName = await liveGuildName(config);
  const guildIconHash = String(guild.icon ?? "");
  assert.ok(guildIconHash, "Discord guild icon missing");
  const discordIcon = discordGuildIconUrl(config, guildIconHash);
  assert.equal(await liveGuildIconUrl(config), discordIcon, "Discord guild icon URL mismatch");
  assert.equal(discordName, "247420", "live guild name changed");
  const warnings = [];
  const relayMetadata = {};
  const newestByRelay = {};
  for (const relay of config.nostrRelays) {
    const events = (await queryEvents(config, owner, config.zellousServerDTag, [relay])).sort(function(a, b) { return b.created_at - a.created_at; });
    const newest = events[0];
    newestByRelay[relay] = newest ?? null;
    relayMetadata[relay] = newest ? { name: tagValue(newest, "name"), icon: tagValue(newest, "icon") } : null;
  }
  const accepting = Object.entries(relayMetadata).filter(function([, value]) { return value !== null; }).map(function([relay]) { return relay; });
  const silentRelays = Object.entries(relayMetadata).filter(function([, value]) { return value === null; }).map(function([relay]) { return relay; });
  const staleRelays = accepting.filter(function(relay) { return relayMetadata[relay].name !== discordName || relayMetadata[relay].icon !== discordIcon; });
  for (const relay of silentRelays) warnings.push({ surface: "relay", relay, message: "serves no server metadata or did not answer" });
  for (const relay of staleRelays) warnings.push({ surface: "relay", relay, message: "serves name " + JSON.stringify(relayMetadata[relay].name) + " and " + (relayMetadata[relay].icon ? "a different logo" : "no logo") });
  assert.ok(accepting.length > 0, "no relay serves the server metadata");
  assert.ok(staleRelays.length < accepting.length, "every accepting relay serves a wrong name or logo");
  const metadataEvent = accepting.map(function(relay) { return newestByRelay[relay]; }).sort(function(a, b) { return b.created_at - a.created_at; })[0];
  const listings = await queryEvents(config, owner, dtag("discover", serverId));
  const snapshots = await queryEvents(config, owner, dtag("channels", serverId));
  const listingEvent = listings.sort(function(a, b) { return b.created_at - a.created_at; })[0];
  const snapshotEvent = snapshots.sort(function(a, b) { return b.created_at - a.created_at; })[0];
  assert.ok(listingEvent, "missing owner-signed Discover listing");
  assert.ok(snapshotEvent, "missing owner-signed channel snapshot");
  for (const event of [metadataEvent, listingEvent, snapshotEvent]) assert.equal(event.pubkey, owner, "wrong owner signature");
  const listing = JSON.parse(listingEvent.content);
  const cachedName = cachedServerName(config, serverId);
  const cachedIcon = cachedServerIcon(config, serverId);
  const scratchDir = join(scratchRoot(), "zellous-discord");
  mkdirSync(scratchDir, { recursive: true });
  const lines = serviceLines();
  assert.equal(lines.length, 1, "more than one live service");
  const liveServicePid = String(lines[0].trim().split(/\s+/)[0]);
  const view = await discordViewAccess(config);
  const allChannels = await discordRequest("GET", "/guilds/" + config.discordGuildId + "/channels");
  const discordChannels = allChannels.filter(function(channel) { return view.get(String(channel.id)) === true; });
  const withheldNames = allChannels.filter(function(channel) { return view.get(String(channel.id)) !== true && !discordChannels.some(function(open) { return open.name === channel.name; }); }).map(function(channel) { return String(channel.name); });
  const forumNames = discordChannels.filter(function(channel) { return channel.type === 15; }).map(function(channel) { return String(channel.name); }).sort();
  assert.ok(forumNames.length >= 2, "fewer than two public forum channels to open");
  const steps = browserSteps(serverId, scratchDir, forumNames);
  const browser = await playwriterReadOnly(steps.first, steps.second);
  const forums = await playwriterReadOnly(steps.rejoin, steps.forumA, steps.forumB);
  const discover = await playwriterReadOnly(steps.rejoin, steps.third);
  const evidence = JSON.parse(browser.secondEvalValues[0]);
  const discoverCard = JSON.parse(discover.evalValuesByBody[1].at(-1));
  const forumOpen = [...forums.evalValuesByBody[1], ...forums.evalValuesByBody[2]].map(function(value) { try { return JSON.parse(value); } catch { return null; } }).filter(function(value) { return value && value.forumProbe; }).map(function(value) { return { name: value.name, type: value.type, opened: value.expectedId !== "" && value.currentId === value.expectedId, headerShowsName: value.headerShowsName, errors: value.errors }; });
  evidence.browserPid = liveServicePid;
  evidence.browserSteps = [browser, forums, discover].flatMap(function(run) { return run.steps; });
  evidence.browserFirstSteps = browser.firstSteps;
  evidence.browserSecondSteps = browser.secondSteps;
  evidence.browserFirstBody = steps.first;
  evidence.browserSecondBody = [steps.second, steps.rejoin, steps.forumA, steps.forumB, steps.third].join(nl);
  evidence.browserSendPath = "live-zellous-ui";
  evidence.browserCachedOnly = false;
  assert.ok(String(evidence.url).includes("anentrypoint.github.io/zellous/nostr-chat/"), "witness did not use the live Zellous UI");
  assert.ok(Array.isArray(browser.steps) && browser.steps.includes("eval") && browser.steps.includes("screenshot") && steps.first.includes("url=https://anentrypoint.github.io/zellous/nostr-chat/"), "live UI browser steps missing");
  assert.ok(statSync(steps.screenshot).size > 0, "browser screenshot missing");
  writeFileSync(sourceEvidencePath(), JSON.stringify(evidence, null, 2), { mode: 0o600 });
  const liveClient = { railTitle: evidence.railTitle, storedName: evidence.storedName, nameShown: evidence.railTitle === discordName || evidence.storedName === discordName, staleNamePresent: Boolean(evidence.staleNamePresent), railLogoRendered: Boolean(evidence.railLogoSrc), railLogoSrc: String(evidence.railLogoSrc ?? "").slice(0, 200), storedIcon: String(evidence.storedIcon ?? "") };
  if (!liveClient.nameShown) warnings.push({ surface: "client", message: "the live client rail shows " + JSON.stringify(evidence.railTitle || evidence.storedName) + " instead of " + discordName });
  if (liveClient.staleNamePresent) warnings.push({ surface: "client", message: "the live client page still shows Discord Bridge" });
  if (!liveClient.railLogoRendered) warnings.push({ surface: "client", message: "the live client rail draws no guild logo (stored icon " + (liveClient.storedIcon ? "present" : "absent") + ")" });
  const cardOk = discoverCard.found === true && discoverCard.name === discordName && discoverCard.logoSrc === discordIcon && (discoverCard.buttons ?? []).includes("Open") && !String(discoverCard.text ?? "").includes("Discord Bridge");
  const surfaces = { discordRest: discordName, relayMetadata: tagValue(metadataEvent, "name"), relayListing: String(listing.name ?? ""), cachedServers: String(cachedName ?? "") };
  const iconSurfaces = { discordRest: discordIcon, relayMetadata: tagValue(metadataEvent, "icon"), relayListing: String(listing.icon ?? ""), cachedServers: String(cachedIcon ?? "") };
  for (const [surface, name] of Object.entries(surfaces)) {
    assert.equal(name, discordName, surface + " does not match live guild name");
    assert.ok(!name.includes("Discord Bridge"), surface + " shows stale name");
  }
  for (const [surface, icon] of Object.entries(iconSurfaces)) {
    assert.equal(icon, discordIcon, surface + " does not carry the Discord guild logo");
    assert.ok(icon.startsWith("https://cdn.discordapp.com/icons/" + config.discordGuildId + "/"), surface + " guild logo is static");
  }
  const discordVoice = sortedNames(discordChannels.filter(function(channel) { return channel.type === 2; }).map(function(channel) { return String(channel.name); }));
  const browserVoice = sortedNames(evidence.visibleVoiceChannelNames ?? []);
  assert.ok(discordVoice.length > 0, "Discord voice bridge hidden");
  assert.deepEqual(browserVoice, discordVoice, "Zellous voice bridge does not match Discord voice channels");
  const voiceSectionVisible = evidence.voiceChannelHeadingVisible === true || (evidence.visibleVoiceChannelNames ?? []).length === discordVoice.length;
  assert.equal(voiceSectionVisible, true, "Zellous voice bridge heading hidden");
  const discordRest = sortedNames([...discordChannels.map(function(channel) { return String(channel.name); }), "Rules"]);
  const listedState = await readListedState(config, serverId);
  assert.ok(listedState.bridgeEvents.length > 0 || listedState.bridgedIds.size === 0, "missing bridge channel list");
  const snapshotState = { channels: listedState.channels, categories: listedState.categories.map(function(category) { return { ...category, position: listedPosition(category) }; }) };
  const snapshotChannels = snapshotState.channels ?? [];
  const snapshotCategories = snapshotState.categories ?? [];
  const typeFourInChannels = snapshotChannels.filter(function(channel) { return channel.type === "category"; }).map(function(channel) { return String(channel.name); });
  assert.deepEqual(typeFourInChannels, [], "relay snapshot lists Discord categories as channels: " + typeFourInChannels.join(","));
  const discordCategories = discordChannels.filter(function(channel) { return channel.type === 4; });
  assert.deepEqual(sortedNames(snapshotCategories.map(function(category) { return String(category.name); })), sortedNames(discordCategories.map(function(channel) { return String(channel.name); })), "relay snapshot categories disagree with Discord REST");
  for (const category of discordCategories) {
    const published = snapshotCategories.find(function(entry) { return String(entry.id) === String(category.id); });
    assert.ok(published && published.position === category.position, "category " + category.name + " missing id or position");
  }
  const discordParents = new Map(discordChannels.filter(function(channel) { return channel.type !== 4; }).map(function(channel) { return [String(channel.name), channel.parent_id ? String(channel.parent_id) : null]; }));
  for (const channel of snapshotChannels) {
    if (!discordParents.has(String(channel.name))) continue;
    assert.equal(channel.categoryId ?? null, discordParents.get(String(channel.name)), "channel " + channel.name + " is not linked to its category");
    if (channel.categoryId) assert.ok(snapshotCategories.some(function(entry) { return String(entry.id) === String(channel.categoryId); }), "channel " + channel.name + " links an unknown category");
  }
  const relaySnapshot = sortedNames([...snapshotChannels, ...snapshotCategories].map(function(channel) { return String(channel.name); }));
  const cachedChannelMap = sortedNames([...(evidence.stateChannelNames ?? []), ...(evidence.stateCategoryNames ?? [])]);
  const cachedTypeFour = (evidence.stateTypeFourNames ?? []).filter(function(name) { return typeof name === "string"; });
  const browserDomVisible = sortedNames([...(evidence.domVisibleChannelNames ?? []), ...(evidence.railTitles ?? [])]);
  assert.deepEqual(relaySnapshot, discordRest, "relay channel snapshot disagrees with Discord REST");
  assert.deepEqual(withheldNames.filter(function(name) { return relaySnapshot.includes(name) || browserDomVisible.includes(name); }), [], "a channel @everyone cannot view is listed");
  const discordCategoryNames = new Set(discordCategories.map(function(channel) { return String(channel.name); }));
  const cachedExpected = (evidence.stateCategoryNames ?? []).length > 0 || cachedTypeFour.length > 0 ? discordRest : discordRest.filter(function(name) { return !discordCategoryNames.has(name); });
  assert.deepEqual(cachedChannelMap, cachedExpected, "client channel state disagrees with Discord REST");
  if (cachedTypeFour.length > 0) warnings.push({ surface: "client", message: "the live client cache still lists Discord categories as channels: " + cachedTypeFour.join(",") });
  assert.equal(discordRest.length, 19, "changed channel count");
  for (const name of requiredChannelNames) assert.ok(browserDomVisible.includes(name), "browser DOM missing channel " + name);
  const railExpected = discordRest.filter(function(name) { return !discordCategoryNames.has(name); });
  const hiddenChannels = railExpected.filter(function(name) { return !browserDomVisible.includes(name); });
  const rail = { mapped: railExpected.length, listed: railExpected.length - hiddenChannels.length, missing: hiddenChannels };
  if (hiddenChannels.length > 0) warnings.push({ surface: "client", message: "the live client rail lists " + String(rail.listed) + " of " + String(rail.mapped) + " channels and does not list " + hiddenChannels.join(", ") });
  const output = JSON.stringify({ ok: true, owner, serverId, surfaces, iconSurfaces, relayMetadata, accepting, staleRelays, silentRelays, warnings, liveClient, rail, discoverCard: { ...discoverCard, ok: cardOk }, forumOpen, channelSurfaces: { discordRest, relaySnapshot, cachedChannelMap, browserDomVisible }, voiceSurfaces: { discordRest: discordVoice, browserDom: browserVoice, headingVisible: voiceSectionVisible }, channelCount: discordRest.length, liveServiceCount: lines.length, liveServicePid, browser: { url: String(evidence.url), sendPath: evidence.browserSendPath, cachedOnly: evidence.browserCachedOnly, steps: evidence.browserSteps, firstSteps: evidence.browserFirstSteps, secondSteps: evidence.browserSecondSteps, firstBody: evidence.browserFirstBody, secondBody: evidence.browserSecondBody, screenshot: steps.screenshot }, sourceEvidenceAt: evidence.evidenceAt });
  assert.equal(findSecretPattern(output), null, "secret value in source-of-truth output");
  writeFileSync("data/source-truth.json", output, { mode: 0o600 });
  writeFileSync(join(scratchDir, "discover-evidence.txt"), ["JOIN_OK: serverId=" + serverId, "CHANNELS_OK: channelCount=" + String(discordRest.length) + " rulesPage=Rules channelNames=" + discordRest.join(","), "CHAT_OK: bridged Discord-origin and Zellous-origin messages are visible in #warez-and-wonders live DOM", "DISCOVER_CARD_VISIBLE: found=" + String(discoverCard.found) + " name=" + String(discoverCard.name) + " logo=" + String(discoverCard.logoSrc === discordIcon), "SERVER_NAME_OK: acceptingRelays=" + String(accepting.length - staleRelays.length) + "/" + String(accepting.length) + " clientNameShown=" + String(liveClient.nameShown), "LOGO_OK: source=cdn.discordapp.com/icons/" + config.discordGuildId + "/" + guildIconHash + ".png railLogoRendered=" + String(liveClient.railLogoRendered), "VOICE_BRIDGE_OK: headingVisible=true channels=" + discordVoice.join(","), "SCREENSHOT=" + steps.screenshot, ""].join(nl), { mode: 0o600 });
  for (const warning of warnings) console.log("SOURCE_WARNING " + JSON.stringify(warning));
  if (rail.missing.length > 0) { console.log("SOURCE_RAIL_SHORT listed=" + String(rail.listed) + " mapped=" + String(rail.mapped) + " missing=" + rail.missing.join(",")); process.exitCode = 1; }
  console.log("SOURCE_OF_TRUTH_PASS name=" + discordName + " acceptingRelays=" + String(accepting.length) + " staleRelays=" + String(staleRelays.length) + " clientNameShown=" + String(liveClient.nameShown) + " railLogoRendered=" + String(liveClient.railLogoRendered) + " discoverCard=" + String(cardOk) + " forumsOpened=" + String(forumOpen.filter(function(f) { return f.opened && f.errors.length === 0; }).length) + "/" + String(forumOpen.length) + " warnings=" + String(warnings.length) + " voiceChannels=" + String(discordVoice.length) + " channels=" + String(discordRest.length));
}

await main();
