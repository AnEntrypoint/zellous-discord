import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { generateSecretKey } from "nostr-tools/pure";
import { WebSocket } from "ws";
import { edgeEvent, guestsContent, rosterEvent } from "../dist/guests/events.js";
import { GuestPresence } from "../dist/guests/engine.js";
import { loadConfigFromEnvFile } from "../dist/config.js";

const wireDir = process.env.WIREWEAVE_DIR ?? "/config/workspace/wireweave";
const schemaPath = join(wireDir, "src/voice-guests-schema.js");

async function compat() {
  if (!existsSync(schemaPath)) { console.log("GUESTS_WITNESS_COMPAT_SKIPPED no wireweave checkout at " + wireDir); return; }
  const schema = await import(schemaPath);
  const key = generateSecretKey();
  const guests = [
    { id: "123456789012345678", name: "Anna [Disc]", avatar: "https://cdn.discordapp.com/avatars/1/a.png", selfMute: true, selfDeaf: false, since: 1800000000000 },
    { id: "223456789012345678", name: "", avatar: "http://insecure.example/a.png", selfMute: false, selfDeaf: true, since: 0 }
  ];
  const content = guestsContent(guests, 1800000001000);
  const parsed = schema.parseGuestsContent(content);
  assert.ok(parsed, "the doc's own parser rejects the bridge's roster content");
  const list = parsed.guests ?? parsed;
  assert.equal(list.length, 2);
  assert.equal(list[0].id, "123456789012345678");
  assert.equal(list[0].selfMute, true);
  assert.equal(list[1].name, "Discord user");
  assert.equal(list[1].avatar, "");
  const roster = rosterEvent(key, "owner:server", "zellousabcdef0123456789", guests, 1800000001, 1800000001000);
  assert.equal(roster.tags[0][1], schema.guestsDtag("zellousabcdef0123456789"));
  const edge = schema.parseEdge(edgeEvent(key, "zellousabcdef0123456789", "123456789012345678", true, 1800000001500));
  assert.ok(edge, "the doc's own parser rejects the bridge's edge event");
  console.log("GUESTS_WITNESS_COMPAT_OK roster " + String(list.length) + " guests, edge parsed " + JSON.stringify(edge).slice(0, 120));
}

async function rate() {
  let clock = 1_000_000;
  const edges = [];
  const publisher = { roster: () => undefined, edge: (room, user, speaking) => edges.push({ user, speaking, at: clock }) };
  const presence = new GuestPresence(() => "room", publisher, { minEdgeGapMs: 220, repeatMs: 3000, rosterDebounceMs: 400, rosterRefreshMs: 120000, now: () => clock });
  for (const id of ["1", "2", "3"]) presence.join("c", { id, name: id, avatar: "", selfMute: false, selfDeaf: false });
  for (let step = 0; step < 600; step += 1) {
    for (const id of ["1", "2", "3"]) presence.setSpeaking(id, (step + Number(id)) % 2 === 0);
    clock += 10;
    presence.tick();
  }
  for (const id of ["1", "2", "3"]) presence.setSpeaking(id, false);
  clock += 400;
  presence.tick();
  let worst = 0;
  for (const user of ["1", "2", "3"]) {
    const times = edges.filter((edge) => edge.user === user).map((edge) => edge.at);
    for (const at of times) worst = Math.max(worst, times.filter((time) => time >= at && time < at + 1000).length);
  }
  assert.ok(worst <= 5, "an edge burst of " + String(worst) + " in one second for one user");
  for (const user of ["1", "2", "3"]) assert.equal(edges.filter((edge) => edge.user === user).at(-1).speaking, false, "ring left on for user " + user);
  console.log("GUESTS_WITNESS_RATE_OK worst " + String(worst) + " edges per second per user, " + String(edges.length) + " edges for 6 s of flapping by 3 users, coalesced " + String(presence.edgesCoalesced));
}

async function watch(seconds) {
  const config = loadConfigFromEnvFile();
  const health = await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health").then((r) => r.json());
  console.log("GUESTS_WATCH serverId=" + String(health.serverId).slice(0, 8) + "... guests=" + JSON.stringify(health.guests));
  const startedAt = Date.now();
  const rows = [];
  const seenIds = new Set();
  await Promise.all(config.nostrRelays.map((url) => new Promise((done) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => { socket.terminate(); done(); }, seconds * 1000);
    socket.on("open", () => socket.send(JSON.stringify(["REQ", "gw", { kinds: [20043], since: Math.floor(startedAt / 1000) }, { kinds: [30078], "#s": [health.serverId], since: Math.floor(startedAt / 1000) - 120 }])));
    socket.on("message", (raw) => {
      try {
        const message = JSON.parse(String(raw));
        if (message[0] !== "EVENT") return;
        const event = message[2];
        const arrivedMs = Date.now();
        const tag = (name) => (event.tags.find((item) => item[0] === name) ?? [])[1];
        const key = event.id;
        const first = !seenIds.has(key);
        seenIds.add(key);
        if (event.kind === 20043 && event.pubkey === health.ownerHex) rows.push({ k: "edge", first, relay: url, arrivedMs, room: tag("r"), u: tag("u"), s: tag("s"), ms: Number(tag("ms")), createdAt: event.created_at, id: event.id.slice(0, 8), expiration: tag("expiration") });
        if (event.kind === 30078 && String(tag("d")).startsWith("zellous-voice-guests:")) {
          const body = JSON.parse(event.content);
          rows.push({ k: "roster", first, relay: url, arrivedMs, room: String(tag("d")).slice("zellous-voice-guests:".length), createdAt: event.created_at, id: event.id.slice(0, 8), guests: (body.guests ?? []).map((g) => g.name + "#" + g.id + (g.selfMute ? " (muted)" : "") + (g.selfDeaf ? " (deaf)" : "")), signedByOwner: event.pubkey === health.ownerHex });
        }
      } catch { return; }
    });
    socket.on("error", () => { clearTimeout(timer); done(); });
  })));
  const firsts = rows.filter((row) => row.first).sort((a, b) => a.arrivedMs - b.arrivedMs);
  for (const row of firsts) {
    const at = new Date(row.arrivedMs).toISOString();
    if (row.k === "roster") console.log("GUESTS_WATCH_ROSTER room=" + row.room + " at=" + at + " created=" + new Date(row.createdAt * 1000).toISOString() + " id=" + row.id + " relay=" + row.relay + " signedByOwner=" + String(row.signedByOwner) + " guests=" + JSON.stringify(row.guests));
    else console.log("GUESTS_WATCH_EDGE room=" + row.room + " at=" + at + " user=" + row.u + " s=" + row.s + " ms=" + new Date(row.ms).toISOString() + " lagMs=" + String(row.arrivedMs - row.ms) + " id=" + row.id + " relay=" + row.relay + " expiration=" + String(row.expiration ?? "none"));
  }
  const edges = firsts.filter((row) => row.k === "edge");
  const perUser = new Map();
  for (const edge of edges) perUser.set(edge.u, [...(perUser.get(edge.u) ?? []), edge.ms].sort((a, b) => a - b));
  let worst = 0;
  let worstArrival = 0;
  for (const times of perUser.values()) for (let i = 0; i < times.length; i += 1) { let n = 0; for (let j = i; j < times.length && times[j] - times[i] < 1000; j += 1) n += 1; worst = Math.max(worst, n); }
  const arrivals = edges.map((edge) => edge.arrivedMs);
  for (let i = 0; i < arrivals.length; i += 1) { let n = 0; for (let j = i; j < arrivals.length && arrivals[j] - arrivals[i] < 100; j += 1) n += 1; worstArrival = Math.max(worstArrival, n); }
  const replayed = edges.filter((edge) => edge.arrivedMs - edge.ms > 5000).length;
  const rosterRooms = new Set(firsts.filter((row) => row.k === "roster").map((row) => row.room));
  console.log("GUESTS_WATCH_DONE edges=" + String(edges.length) + " rosters=" + String(firsts.filter((row) => row.k === "roster").length) + " rosterRooms=" + String(rosterRooms.size) + " rawEvents=" + String(rows.length) + " worstEdgesPerUserSecond=" + String(worst) + " worstEdgesArrivingWithin100ms=" + String(worstArrival) + " edgesArrivingMoreThan5sAfterTheirMs=" + String(replayed));
  assert.ok(worst <= 5, "more than 5 edges per second per user were published: " + String(worst));
  assert.equal(replayed, 0, "edges older than 5 s arrived during the watch: a relay replayed stored edges");
}

const command = process.argv[2] ?? "offline";
if (command === "offline") { await compat(); await rate(); console.log("GUESTS_WITNESS_OK"); }
else if (command === "watch") await watch(Number(process.argv[3] ?? 60));
else { console.log("usage: guests-witness.mjs offline | watch <seconds>"); process.exit(2); }
