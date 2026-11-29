import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { playwriter } from "./playwriter.mjs";

const nl = String.fromCharCode(10);

export function judgeRail(probe) {
  assert.ok(probe && probe.railLoaded === true, "the live client rail did not load");
  assert.equal(probe.joinedVoice, false, "the visitor joined voice, so this is not a before-join read");
  assert.ok(probe.voiceChannelNames.length > 0, "no voice channel in the rail");
  assert.ok(probe.occupantNames.some(function(name) { return name === "Discord bridge"; }), "the rail does not show Discord bridge as a voice room occupant before join: " + JSON.stringify(probe.occupantNames));
}

function selfTest() {
  const good = { railLoaded: true, joinedVoice: false, voiceChannelNames: ["a"], occupantNames: ["x", "Discord bridge"] };
  judgeRail(good);
  for (const [value, label] of [[{ ...good, railLoaded: false }, "an unloaded rail"], [{ ...good, joinedVoice: true }, "a joined visitor"], [{ ...good, voiceChannelNames: [] }, "no voice channel"], [{ ...good, occupantNames: ["x"] }, "a missing bridge occupant"], [null, "no probe"]]) {
    let threw = false;
    try { judgeRail(value); } catch { threw = true; }
    assert.ok(threw, label + " did not fail");
  }
  console.log("VOICE_RAIL_WITNESS_SELF_TEST_PASS cases=6");
}

async function main() {
  const config = loadConfigFromEnvFile();
  const serverId = resolveServerId(config, ownerHex(config));
  const join = "eval=(async function(){var sid=" + JSON.stringify(serverId) + ";localStorage.removeItem('zn_servers');localStorage.removeItem('zn_lastServer');await window.__zellous.servers.join(sid);await window.__zellous.servers.switchTo(sid);return 'ready'})()";
  const probe = "eval=(function(){var z=window.__zellous;var body=String(document.body.innerText||'');var voice=[];var occupants=[];try{var rooms=(z.wireweave.channels.channels||[]).filter(function(c){return c.type==='voice'||c.type==='audio'});voice=rooms.map(function(c){return String(c.name)})}catch(e){}var els=Array.from(document.querySelectorAll('*')).filter(function(e){return e.children.length===0&&String(e.textContent||'').trim()==='Discord bridge'});occupants=els.map(function(e){return String(e.textContent).trim()});if(!occupants.length&&body.indexOf('Discord bridge')>=0)occupants=['(text only)'];var joined=false;try{joined=Boolean(z.wireweave.voice&&z.wireweave.voice.roomId)}catch(e){}return JSON.stringify({railLoaded:body.length>200,joinedVoice:joined,voiceChannelNames:voice,occupantNames:occupants,bodyHasName:body.indexOf('Discord bridge')>=0})})()";
  const scratch = join(process.env.HYPERAGENT_SCRATCH || "/config/workspace/tmp", "zellous-discord");
  mkdirSync(scratch, { recursive: true });
  const shot = join(scratch, "voice-rail.png");
  const first = ["url=https://anentrypoint.github.io/zellous/nostr-chat/", "wait=9000", join, "wait=12000", "screenshot=" + shot].join(nl);
  const second = ["wait=1000", probe].join(nl);
  const browser = await playwriter(first, second);
  const value = JSON.parse(browser.secondEvalValues[0]);
  writeFileSync(join(scratch, "voice-rail-result.json"), JSON.stringify(value), { mode: 0o600 });
  judgeRail(value);
  console.log("VOICE_RAIL_WITNESS_PASS occupants=" + JSON.stringify(value.occupantNames) + " voiceChannels=" + String(value.voiceChannelNames.length));
}

if (process.argv.includes("--self-test")) selfTest();
else await main();
