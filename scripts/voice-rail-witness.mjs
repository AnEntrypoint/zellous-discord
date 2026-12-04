import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { playwriterReadOnly } from "./playwriter.mjs";
import { scratchRoot } from "./lib/env.mjs";
import { until } from "./lib/wait.mjs";

const nl = String.fromCharCode(10);

export function judgeRail(probe) {
  assert.ok(probe && probe.railLoaded === true, "the live client rail did not load");
  assert.equal(probe.joinedVoice, false, "the visitor joined voice, so this is not a before-join read");
  assert.equal(probe.bridgeConnected, true, "the bridge peer is not in any Zellous voice room (health zellousVoiceBridge.connected=" + String(probe.bridgeConnected) + "), so the rail cannot show it: " + JSON.stringify(probe.occupantNames));
  assert.ok(probe.voiceChannelNames.length > 0, "no voice channel in the rail");
  if (probe.guestsPresent > 0) {
    assert.ok((probe.guestRows ?? []).length > 0, "people are in a bridged Discord voice channel and the rail lists none of them via Discord: " + JSON.stringify(probe.occupantNames));
    assert.ok((probe.guestsUnderVoiceChannel ?? []).length >= probe.guestRows.length, "a Discord guest is listed outside every voice channel");
    return;
  }
  assert.ok((probe.occupantUnderVoiceChannel ?? []).length > 0, "Discord bridge is not listed under a voice channel in the rail: " + JSON.stringify(probe.occupantUnderVoiceChannel));
  assert.ok(probe.occupantNames.some(function(name) { return /Discord bridge$/.test(name); }), "the rail does not show Discord bridge as a voice room occupant before join: " + JSON.stringify(probe.occupantNames));
}

function selfTest() {
  const good = { bridgeConnected: true, railLoaded: true, joinedVoice: false, voiceChannelNames: ["a"], occupantNames: ["x", "Discord bridge"], occupantUnderVoiceChannel: ["a"] };
  judgeRail(good);
  for (const [value, label] of [[{ ...good, railLoaded: false }, "an unloaded rail"], [{ ...good, joinedVoice: true }, "a joined visitor"], [{ ...good, voiceChannelNames: [] }, "no voice channel"], [{ ...good, occupantNames: ["x"] }, "a missing bridge occupant"], [{ ...good, occupantUnderVoiceChannel: [] }, "a bridge outside every voice channel"], [{ ...good, bridgeConnected: false }, "a bridge peer absent from every voice room"], [null, "no probe"]]) {
    let threw = false;
    try { judgeRail(value); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  const guests = { ...good, guestsPresent: 1, guestRows: ["Ann"], guestsUnderVoiceChannel: ["a"], occupantNames: [], occupantUnderVoiceChannel: [] };
  judgeRail(guests);
  assert.throws(() => judgeRail({ ...guests, guestRows: [], guestsUnderVoiceChannel: [] }), "a missing guest did not fail");
  assert.throws(() => judgeRail({ ...guests, guestsUnderVoiceChannel: [] }), "a guest outside every channel did not fail");
  assert.throws(() => judgeRail({ ...guests, guestsPresent: 0 }), "no guests and no bridge occupant did not fail");
  console.log("VOICE_RAIL_WITNESS_SELF_TEST_PASS cases=12");
}

async function main() {
  const config = loadConfigFromEnvFile();
  const serverId = resolveServerId(config, ownerHex(config));
  const healthUrl = "http://127.0.0.1:" + String(config.healthPort) + "/health";
  const before = await (await fetch(healthUrl, { signal: AbortSignal.timeout(10000) })).json();
  const shows = Number(before.guests?.present ?? 0) > 0 ? "document.querySelectorAll('.vu[data-via=discord]').length>0" : "String(document.body.textContent||'').indexOf('Discord bridge')>=0";
  const joinStep = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";localStorage.removeItem('zn_servers');localStorage.removeItem('zn_lastServer');await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
  const probe = "eval=(function(){var z=window.__zellous;var body=String(document.body.innerText||'');var voice=[];var occupants=[];try{var rooms=(z.wireweave.channels.channels||[]).filter(function(c){return c.type==='voice'||c.type==='audio'});voice=rooms.map(function(c){return String(c.name)})}catch(e){}var els=Array.from(document.querySelectorAll('*')).filter(function(e){return String(e.textContent||'').indexOf('Discord bridge')>=0&&!Array.from(e.children).some(function(c){return String(c.textContent||'').indexOf('Discord bridge')>=0})});occupants=els.map(function(e){return String(e.textContent).trim().slice(0,80)});var links=Array.from(document.querySelectorAll('a[title]')).filter(function(l){return voice.indexOf(String(l.getAttribute('title')).split(': published by the bridge')[0])>=0});var under=els.map(function(e){var prev=null;links.forEach(function(l){if(l.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING)prev=l});return prev?String(prev.getAttribute('title')).split(': published by the bridge')[0]:''}).filter(Boolean);var rows=Array.from(document.querySelectorAll('.vu[data-via=discord]'));var guestRows=rows.map(function(e){var n=e.querySelector('.ds-g3-vu-nm');return String(n?n.textContent:e.textContent).trim().slice(0,80)});var guestUnder=rows.map(function(e){var prev=null;links.forEach(function(l){if(l.compareDocumentPosition(e)&Node.DOCUMENT_POSITION_FOLLOWING)prev=l});return prev?String(prev.getAttribute('title')).split(': published by the bridge')[0]:''}).filter(Boolean);var client={};try{var p=z.wireweave.pool;client={subs:p.subs.size,voiceSubs:Array.from(p.subs.keys()).filter(function(s){return /voice-rooms/.test(s)}).length,queuedPerRelay:Array.from(p.relays.values()).map(function(r){return r.queue&&r.queue.length||0}),readyRelays:Array.from(p.relays.values()).filter(function(r){return r.ws&&r.ws.readyState===1}).length}}catch(e){client={error:String(e&&e.message)}}var joined=false;try{joined=Boolean(z.wireweave.voice&&z.wireweave.voice.roomId)}catch(e){}return JSON.stringify({railLoaded:body.length>200,joinedVoice:joined,voiceChannelNames:voice,occupantNames:occupants,occupantUnderVoiceChannel:under,guestRows:guestRows,guestsUnderVoiceChannel:guestUnder,client:client,bodyHasName:body.indexOf('Discord bridge')>=0})})()";
  const scratch = join(scratchRoot(), "zellous-discord");
  mkdirSync(scratch, { recursive: true });
  const shot = join(scratch, "voice-rail.png");
  const first = ["url=https://anentrypoint.github.io/zellous/nostr-chat/", "wait=9000", joinStep, "wait=12000", "screenshot=" + shot].join(nl);
  const second = [until("voice rail occupants", shows, 20000, { soft: true }), "wait=1000", probe].join(nl);
  const browser = await playwriterReadOnly(first, second);
  const value = JSON.parse(browser.secondEvalValues.at(-1));
  const health = await (await fetch(healthUrl, { signal: AbortSignal.timeout(10000) })).json();
  value.bridgeConnected = health.zellousVoiceBridge?.connected === true;
  value.bridgeChannel = health.zellousVoiceBridge?.channel ?? null;
  value.guestsPresent = Number(health.guests?.present ?? 0);
  writeFileSync(join(scratch, "voice-rail-result.json"), JSON.stringify(value), { mode: 0o600 });
  console.log("VOICE_RAIL_CLIENT " + JSON.stringify(value.client));
  judgeRail(value);
  console.log("VOICE_RAIL_WITNESS_PASS occupants=" + JSON.stringify(value.occupantNames) + " discordGuestsListed=" + String(value.guestRows.length) + " discordGuestsPresent=" + String(value.guestsPresent) + " voiceChannels=" + String(value.voiceChannelNames.length));
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
