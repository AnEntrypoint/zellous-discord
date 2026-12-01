import assert from "node:assert/strict";
import { WebSocketServer, WebSocket } from "ws";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { GuestPresence } from "../dist/guests/engine.js";
import { RelayGuestPublisher } from "../dist/guests/publisher.js";
import { guestVoiceHandler, guestVoiceState } from "../dist/guests/voice-state.js";
import { profileFromParts } from "../dist/live/profile.js";
import { guestsDtag } from "../dist/guests/events.js";

const PORT = Number(process.env.GUESTS_PROBE_PORT ?? 8799);
const GUILD = "367741339393327104";
const ROOMS = { "1001": "zellousroomA000000000001", "1002": "zellousroomB000000000002" };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stored = [];
const subscribers = new Set();
const server = new WebSocketServer({ port: PORT });
server.on("connection", (socket) => {
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message[0] === "EVENT") { stored.push(message[1]); for (const sub of subscribers) sub(message[1]); socket.send(JSON.stringify(["OK", message[1].id, true, ""])); }
    if (message[0] === "REQ") subscribers.add((event) => socket.send(JSON.stringify(["EVENT", message[1], event])));
  });
});
await new Promise((resolve) => server.once("listening", resolve));

const key = generateSecretKey();
const owner = getPublicKey(key);
const heard = [];
const reader = new WebSocket("ws://127.0.0.1:" + String(PORT));
await new Promise((resolve) => reader.once("open", resolve));
reader.on("message", (raw) => { const message = JSON.parse(String(raw)); if (message[0] === "EVENT") heard.push({ at: Date.now(), event: message[2] }); });
reader.send(JSON.stringify(["REQ", "probe", { kinds: [30078, 20043] }]));
const writer = new WebSocket("ws://127.0.0.1:" + String(PORT));
await new Promise((resolve) => writer.once("open", resolve));
const pool = { publish(event) { writer.send(JSON.stringify(["EVENT", event])); } };

const publisher = new RelayGuestPublisher(pool, key, owner + ":discord-" + GUILD, { warn: (m, d) => console.log("WARN", m, JSON.stringify(d)) });
const presence = new GuestPresence((channelId) => ROOMS[channelId] ?? null, publisher, undefined, () => Object.values(ROOMS));
presence.start();
const handle = guestVoiceHandler(presence, (userId, hint) => profileFromParts(GUILD, userId, hint));

const member = { nickname: "Pika Nick", avatar: null, user: { id: "491339737274253346", bot: false, username: "pika", globalName: "Pika", avatar: "abc123" } };
const voice = (channelId, flags = {}) => ({ id: member.user.id, channelId, selfMute: false, selfDeaf: false, serverMute: false, serverDeaf: false, member, ...flags });
let previous = null;
const feed = (next) => { const state = guestVoiceState(next, previous); previous = next && next.channelId ? next : null; if (state) handle(state); return Date.now(); };

function rosterOf(room, since) {
  const found = heard.filter((row) => row.at >= since && row.event.kind === 30078 && row.event.tags.some((tag) => tag[0] === "d" && tag[1] === guestsDtag(room)));
  return found.length === 0 ? null : { at: found[0].at, guests: JSON.parse(found[found.length - 1].event.content).guests, count: found.length };
}

async function step(name, action, expectations) {
  const since = Date.now();
  action();
  const deadline = since + 3000;
  let result = {};
  while (Date.now() < deadline) {
    result = {};
    let satisfied = true;
    for (const [room, check] of Object.entries(expectations)) {
      const roster = rosterOf(room, since);
      result[room] = roster;
      if (!roster || !check(roster.guests)) satisfied = false;
    }
    if (satisfied) break;
    await sleep(25);
  }
  const rows = Object.entries(expectations).map(([room, check]) => {
    const roster = result[room];
    assert.ok(roster && check(roster.guests), name + ": roster for " + room + " did not reach the expected state: " + JSON.stringify(roster));
    return room.slice(-4) + "=" + JSON.stringify(roster.guests.map((g) => ({ id: g.id, name: g.name, selfMute: g.selfMute, selfDeaf: g.selfDeaf }))) + " after " + String(roster.at - since) + " ms";
  });
  const worst = Math.max(...Object.values(result).map((roster) => roster.at - since));
  assert.ok(worst < 1500, name + ": roster took " + String(worst) + " ms, the 45 s heartbeat must not be what carries it");
  console.log("GUESTS_PROBE_STEP " + name + " -> " + rows.join(" ; "));
}

const A = ROOMS["1001"];
const B = ROOMS["1002"];
const only = (flags) => (guests) => guests.length === 1 && guests[0].id === member.user.id && Object.entries(flags).every(([k, v]) => guests[0][k] === v);
const empty = (guests) => guests.length === 0;

await sleep(1500);
heard.length = 0;
await step("join", () => feed(voice("1001")), { [A]: only({ selfMute: false, selfDeaf: false, name: "Pika Nick" }) });
await step("self-mute", () => feed(voice("1001", { selfMute: true })), { [A]: only({ selfMute: true, selfDeaf: false }) });
await step("unmute", () => feed(voice("1001")), { [A]: only({ selfMute: false, selfDeaf: false }) });
await step("self-deafen", () => feed(voice("1001", { selfMute: true, selfDeaf: true })), { [A]: only({ selfMute: true, selfDeaf: true }) });
await step("undeafen", () => feed(voice("1001")), { [A]: only({ selfMute: false, selfDeaf: false }) });
await step("server-mute", () => feed(voice("1001", { serverMute: true })), { [A]: only({ selfMute: true }) });
await step("server-unmute", () => feed(voice("1001")), { [A]: only({ selfMute: false }) });

const ringEdges = () => heard.filter((row) => row.event.kind === 20043).map((row) => row.event.tags.find((tag) => tag[0] === "s")[1] + "@" + row.event.tags.find((tag) => tag[0] === "r")[1].slice(-4));
const edgesBefore = heard.filter((row) => row.event.kind === 20043).length;
presence.setSpeaking(member.user.id, true);
await sleep(300);
feed(voice("1001", { selfMute: true }));
await sleep(600);
const newEdges = heard.filter((row) => row.event.kind === 20043).slice(edgesBefore).map((row) => row.event.tags.find((tag) => tag[0] === "s")[1]);
assert.deepEqual(newEdges, ["1", "0"], "self-mute while speaking must send a stop edge: " + JSON.stringify(newEdges));
presence.setSpeaking(member.user.id, true);
await sleep(400);
assert.equal(heard.filter((row) => row.event.kind === 20043).slice(edgesBefore).length, 2, "a muted user must not start a ring");
console.log("GUESTS_PROBE_STEP mute-while-speaking -> edges " + JSON.stringify(newEdges) + " and no ring while muted " + JSON.stringify(ringEdges().slice(-2)));
await step("unmute-after-speaking", () => feed(voice("1001")), { [A]: only({ selfMute: false }) });

await step("move-to-other-bridged-channel", () => feed(voice("1002", { selfMute: true })), { [A]: empty, [B]: only({ selfMute: true }) });
await step("move-to-unbridged-channel", () => feed(voice("9999")), { [B]: empty });
await step("rejoin", () => feed(voice("1001")), { [A]: only({ selfMute: false }) });
await step("leave", () => feed({ ...voice(null) }), { [A]: empty });

const bot = guestVoiceState({ ...voice("1001"), member: { ...member, user: { ...member.user, bot: true } } }, null);
assert.equal(bot, null, "a bot voice state must be ignored");
const beforeHeartbeat = heard.filter((row) => row.event.kind === 30078).length;
assert.ok(beforeHeartbeat >= 10);
assert.equal(heard.every((row) => row.event.pubkey === owner), true);
presence.stop();
publisher.stop();
reader.close();
writer.close();
server.close();
console.log("GUESTS_PROBE_PASS steps=13 rosterEvents=" + String(heard.filter((row) => row.event.kind === 30078).length) + " edges=" + String(heard.filter((row) => row.event.kind === 20043).length));
process.exit(0);
