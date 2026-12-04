import assert from "node:assert/strict";
import { SimplePool } from "nostr-tools";
import { BRIDGE_RELAY_QUORUM, loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { discordRequestWithToken } from "../dist/discord-rest.js";
import { discordViewAccess } from "../dist/live/carry-access.js";
import { discordIdOf } from "../dist/live/carry.js";
import { bridgeListDtag, listedTopic, mergeLists, readListedState, splitList } from "../dist/live/bridge-list.js";
import { channelStateContent, parseChannelState } from "../dist/nostr.js";

const room = function(digit) { return "room-" + String(digit).repeat(18); };

export function judgeMove(ownerContent, bridgeContents, openIds, hiddenIds) {
  const own = parseChannelState(ownerContent);
  const merged = mergeLists(ownerContent, bridgeContents);
  assert.deepEqual(splitList(own).bridge.channels.map(function(entry) { return entry.id; }), [], "the owner list still holds mirrored channels");
  const listed = merged.channels.map(function(entry) { return discordIdOf(entry.id); }).filter(Boolean);
  assert.equal(new Set(listed).size, listed.length, "a channel is listed twice");
  assert.deepEqual([...openIds].filter(function(id) { return !listed.includes(id); }).sort(), [], "an open Discord channel is on neither list");
  assert.deepEqual(listed.filter(function(id) { return hiddenIds.has(id); }), [], "a hidden Discord channel is listed");
  return { listed: listed.length, mirrored: merged.bridgedIds.size };
}

export function judgeMarks(merged, discordChannels) {
  const real = new Map(discordChannels.map(function(channel) { return [channel.id, channel]; }));
  const mirrored = merged.channels.filter(function(entry) { return merged.bridgedIds.has(String(entry.id)) && real.has(discordIdOf(entry.id)); }).map(function(entry) { return { entry, channel: real.get(discordIdOf(entry.id)) }; });
  assert.deepEqual(mirrored.filter(function(item) { return item.channel.nsfw === true && item.entry.nsfw !== true; }).map(function(item) { return item.channel.id; }), [], "an age restricted Discord channel is listed without its age mark");
  const topical = mirrored.filter(function(item) { return listedTopic(item.channel.topic) !== ""; });
  const matching = topical.filter(function(item) { return item.entry.topic === listedTopic(item.channel.topic); });
  assert.ok(topical.length === 0 || matching.length > 0, "no mirrored channel carries its Discord topic");
  return { topics: matching.length, drifted: topical.filter(function(item) { return !matching.includes(item); }).map(function(item) { return item.channel.id; }), ageMarked: mirrored.filter(function(item) { return item.entry.nsfw === true; }).length };
}

function selfTest() {
  const channels = [
    { id: room(1), name: "chat", type: "text", categoryId: "9".repeat(18), position: 3, topic: "about <#123456789012345678>  rules", nsfw: true },
    { id: room(2), name: "closed", type: "text", restricted: true, position: 4 },
    { id: room(3), name: "lounge", type: "voice", position: 0 },
    { id: room(4), name: "Lounge", type: "voice", position: 1 },
    { id: room(5), name: "stage", type: "stage", position: 2 },
    { id: "rules", name: "Rules", type: "page", position: 0 }
  ];
  const categories = [{ id: "9".repeat(18), name: "cat", position: 1 }];
  const split = splitList({ channels, categories });
  assert.deepEqual(split.bridge.channels.map(function(entry) { return entry.id; }), [room(1)]);
  assert.deepEqual([split.bridge.channels[0].topic, split.bridge.channels[0].nsfw], ["about rules", true]);
  const owner = channelStateContent(split.owner.channels, split.owner.categories);
  const bridge = channelStateContent(split.bridge.channels, split.bridge.categories);
  const merged = mergeLists(owner, [bridge]);
  assert.deepEqual(merged.channels.map(function(entry) { return entry.id; }).sort(), channels.map(function(entry) { return entry.id; }).sort(), "the merged list lost or doubled a channel");
  assert.equal(merged.channels.find(function(entry) { return entry.id === room(2); }).restricted, true);
  const open = new Set(["1", "3", "4", "5"].map(function(digit) { return digit.repeat(18); }));
  const hidden = new Set(["6".repeat(18)]);
  const ok = judgeMove(channelStateContent(split.owner.channels.filter(function(entry) { return entry.type !== "voice" && entry.type !== "stage"; }), []), [channelStateContent([...split.bridge.channels, { id: room(3), name: "lounge", type: "voice" }, { id: room(4), name: "den", type: "voice" }, { id: room(5), name: "talk", type: "text" }], split.bridge.categories)], open, hidden);
  assert.equal(ok.listed, 5);
  assert.throws(function() { judgeMove(channelStateContent(channels, categories), [bridge], open, hidden); }, /still holds mirrored/);
  assert.throws(function() { judgeMove(owner, [], open, hidden); }, /neither list/);
  assert.throws(function() { judgeMove(owner, [channelStateContent([...split.bridge.channels, { id: room(6), name: "secret", type: "text" }], [])], open, hidden); }, /hidden/);
  const discord = [{ id: "1".repeat(18), topic: "about <#123456789012345678> rules", nsfw: true }];
  assert.deepEqual(judgeMarks(merged, discord), { topics: 1, drifted: [], ageMarked: 1 });
  const bare = mergeLists(owner, [channelStateContent(split.bridge.channels.map(function(entry) { return { ...entry, nsfw: false }; }), split.bridge.categories)]);
  assert.throws(function() { judgeMarks(bare, discord); }, /age mark/);
  const silent = mergeLists(owner, [channelStateContent(split.bridge.channels.map(function(entry) { return { ...entry, topic: "" }; }), split.bridge.categories)]);
  assert.throws(function() { judgeMarks(silent, discord); }, /topic/);
  console.log("BRIDGE_LIST_WITNESS_SELF_TEST_PASS cases=10");
}

async function live() {
  const config = loadConfigFromEnvFile();
  const serverId = resolveServerId(config, ownerHex(config));
  const view = await discordViewAccess(config);
  const channels = await discordRequestWithToken(config.discordToken.reveal(), "GET", "/guilds/" + config.discordGuildId + "/channels");
  const open = new Set(channels.filter(function(channel) { return channel.type !== 4 && view.get(channel.id) === true; }).map(function(channel) { return channel.id; }));
  const hidden = new Set(channels.filter(function(channel) { return view.get(channel.id) !== true; }).map(function(channel) { return channel.id; }));
  const state = await readListedState(config, serverId);
  assert.ok(state.ownerEvent, "no owner list");
  assert.ok(state.bridgeEvents.length > 0, "no bridge list");
  const result = judgeMove(state.ownerEvent.content, state.bridgeEvents.map(function(event) { return event.content; }), open, hidden);
  assert.ok(result.mirrored > 0, "nothing is on the bridge list");
  const marks = judgeMarks(state, channels);
  for (const id of marks.drifted) console.log("BRIDGE_LIST_WITNESS_WARNING the listed topic of " + id + " differs from Discord until a list publisher runs");
  const signed = [...state.bridgeEvents].sort(function(a, b) { return parseChannelState(b.content).channels.length - parseChannelState(a.content).channels.length; })[0];
  const pool = new SimplePool();
  const serving = [];
  await Promise.all(config.nostrRelays.map(async function(relay) {
    const events = await pool.querySync([relay], { kinds: [30078], authors: [signed.pubkey], "#d": [bridgeListDtag(serverId)] }, { maxWait: 8000 }).catch(function() { return []; });
    if (events.some(function(event) { return event.id === signed.id; })) serving.push(relay);
    else console.log("BRIDGE_LIST_WITNESS_WARNING " + relay + " does not serve the newest bridge list");
  }));
  assert.ok(serving.length >= Math.min(BRIDGE_RELAY_QUORUM, config.nostrRelays.length), "the bridge list is served by " + serving.length + " relays");
  const health = await (await fetch("http://127.0.0.1:" + String(process.env.HEALTH_PORT ?? 8789) + "/health", { signal: AbortSignal.timeout(8000) })).json();
  const unlisted = (health.carry?.notCarried ?? []).filter(function(item) { return item.reason !== "hidden-on-discord" && open.has(item.id); });
  assert.equal(health.carry?.known, true, "the live bridge does not know the channel list");
  assert.deepEqual(unlisted, [], "the live bridge does not carry an open channel");
  console.log("BRIDGE_LIST_WITNESS_PASS signer=" + state.signer + " listed=" + result.listed + " mirrored=" + result.mirrored + " topics=" + marks.topics + " ageMarked=" + marks.ageMarked + " owner=" + parseChannelState(state.ownerEvent.content).channels.length + " relays=" + serving.length + "/" + config.nostrRelays.length + " carried=" + health.carry.carried);
  process.exit(0);
}

if (process.argv.includes("--self-test")) selfTest();
else await live();
