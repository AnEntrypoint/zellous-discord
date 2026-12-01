import assert from "node:assert/strict";
import { WebSocketServer, WebSocket } from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import OpusScript from "opusscript";
import { AudioSettings } from "../dist/voice/audio-settings.js";
import { OpusMixer } from "../dist/voice/mixer.js";
import { QualityPolicy, QUALITY_PREFIX } from "../dist/voice/quality-policy.js";
import { RolesView } from "../dist/radio/schema.js";
import { HealthServer } from "../dist/health.js";
import { Metrics } from "../dist/observability.js";

const PORT = Number(process.env.QUALITY_PROBE_PORT ?? 8797);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ownerKey = generateSecretKey(), adminKey = generateSecretKey(), modKey = generateSecretKey(), strangerKey = generateSecretKey();
const owner = getPublicKey(ownerKey), admin = getPublicKey(adminKey), mod = getPublicKey(modKey);
const serverId = owner + ":discord-probe";
const ROOM = "zellousprobe0000000000a", OTHER = "zellousprobe0000000000b";
const now = () => Math.floor(Date.now() / 1000);

const stored = [];
const subs = new Map();
const matches = (filters, event) => filters.some((f) => (!f.kinds || f.kinds.includes(event.kind)) && (!f["#d"] || f["#d"].includes((event.tags.find((t) => t[0] === "d") ?? [])[1])));
const server = new WebSocketServer({ port: PORT });
server.on("connection", (socket) => {
  socket.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (message[0] === "EVENT") { stored.push(message[1]); for (const [sub, entry] of subs) if (matches(entry.filters, message[1])) entry.socket.send(JSON.stringify(["EVENT", sub, message[1]])); socket.send(JSON.stringify(["OK", message[1].id, true, ""])); }
    if (message[0] === "REQ") { const filters = message.slice(2); subs.set(message[1], { socket, filters }); for (const event of stored) if (matches(filters, event)) socket.send(JSON.stringify(["EVENT", message[1], event])); socket.send(JSON.stringify(["EOSE", message[1]])); }
  });
});
await new Promise((resolve) => server.once("listening", resolve));
const client = new WebSocket("ws://127.0.0.1:" + String(PORT));
await new Promise((resolve) => client.once("open", resolve));
const writer = new WebSocket("ws://127.0.0.1:" + String(PORT));
await new Promise((resolve) => writer.once("open", resolve));
const handlers = new Map();
client.on("message", (raw) => { const message = JSON.parse(String(raw)); if (message[0] === "EVENT") handlers.get(message[1])?.(message[2]); });
const pool = { subscribe(id, filters, onEvent) { handlers.set(id, onEvent); client.send(JSON.stringify(["REQ", id, ...filters])); }, unsubscribe(id) { handlers.delete(id); client.send(JSON.stringify(["CLOSE", id])); } };
const publish = (key, tags, content, created = now()) => { const event = finalizeEvent({ kind: 30078, created_at: created, tags, content: typeof content === "string" ? content : JSON.stringify(content) }, key); writer.send(JSON.stringify(["EVENT", event])); return event; };
const quality = (key, room, body, created) => publish(key, [["d", QUALITY_PREFIX + room], ["s", serverId]], { v: 1, ts: Date.now(), ...body }, created);
const roles = (key, admins, mods, created = now()) => publish(key, [["d", "zellous-roles:" + serverId]], { admins, mods, editors: [] }, created);

const roleView = new RolesView(serverId);
pool.subscribe("roles", [{ kinds: [30078], "#d": ["zellous-roles:" + serverId] }], (event) => { if (roleView.apply(event)) policy.rolesChanged(); });
const audio = new AudioSettings(null);
audio.setDiscordLimits(15500, 128000);
let currentRoom = ROOM;
const logs = [];
const policy = new QualityPolicy(pool, serverId, () => new Map([[ROOM, "probe-room"], [OTHER, "other-room"]]), roleView, () => currentRoom, audio, { info: (message, detail) => logs.push(message + " " + JSON.stringify(detail ?? {})) });
policy.start();
const d2z = new OpusMixer(() => undefined, 20, 0, 15000, null, audio, "d2z");
const z2d = new OpusMixer(() => undefined, 20, 0, 15000, null, audio, "z2d");
const health = new HealthServer(0, new Metrics(), () => ({ status: "ok" }), () => ({ status: 200, body: {} }), { host: "127.0.0.1", authToken: null, audio });
await health.start();

roles(ownerKey, [admin], [mod]);
await sleep(300);

function line(name, direction = "d2z") {
  const e = audio.effectiveEncode(direction);
  console.log("QUALITY_PROBE_STEP " + name + " | " + direction + " bitrate " + String(e.bitrate) + " (" + e.source.bitrate + ") stereo " + String(!e.forceMono) + " (" + e.source.stereo + ") fec " + String(e.fec) + " (" + e.source.fec + ")");
  return e;
}
async function until(check, label) { for (let i = 0; i < 80; i += 1) { if (check()) return; await sleep(50); } assert.fail("timed out: " + label); }
const tick = (mixer) => mixer.tick();

let e = line("no policy, config fallback");
assert.deepEqual([e.bitrate, e.source.bitrate, e.forceMono, e.fec], [128000, "discord-limit", false, true]);

quality(ownerKey, ROOM, { bitrateKbps: 64, stereo: false, fec: false });
await until(() => audio.effectiveEncode("d2z").source.bitrate === "policy", "owner policy");
e = line("owner policy 64 kbit/s mono no FEC");
assert.deepEqual([e.bitrate, e.forceMono, e.fec, e.source.stereo, e.source.fec], [64000, true, false, "policy", "policy"]);
const zd = line("same policy, Discord-bound mix (applyTo zellous)", "z2d");
assert.deepEqual([zd.bitrate, zd.source.bitrate], [128000, "discord-limit"]);

quality(adminKey, ROOM, { bitrateKbps: 32, stereo: true, fec: true }, now() + 1);
await until(() => audio.effectiveEncode("d2z").bitrate === 32000, "admin policy newer");
e = line("admin policy 32 kbit/s stereo FEC (newer wins)");
assert.deepEqual([e.bitrate, e.forceMono, e.fec], [32000, false, true]);
const before = JSON.stringify(policy.health().rejected);

quality(strangerKey, ROOM, { bitrateKbps: 510, stereo: true, fec: true }, now() + 5);
quality(modKey, ROOM, { bitrateKbps: 500, stereo: true, fec: true }, now() + 6);
await until(() => (policy.health().rejected["signer-not-admin"] ?? 0) >= 2, "stranger and moderator rejected");
e = line("stranger and moderator ignored");
assert.equal(e.bitrate, 32000);

quality(adminKey, ROOM, { bitrateKbps: 400, stereo: true, fec: true }, now() - 100);
await sleep(400);
assert.equal(audio.effectiveEncode("d2z").bitrate, 32000, "an older event replaced a newer policy");
console.log("QUALITY_PROBE_STEP older event ignored | bitrate stays 32000");

quality(adminKey, ROOM, { bitrateKbps: 300, stereo: true, fec: true }, now() + 4000);
await until(() => (policy.health().rejected.future ?? 0) >= 1, "future event rejected");
assert.equal(audio.effectiveEncode("d2z").bitrate, 32000);
console.log("QUALITY_PROBE_STEP future dated event rejected | bitrate stays 32000");

publish(adminKey, [["d", QUALITY_PREFIX + ROOM], ["s", serverId]], "{not json", now() + 8);
publish(adminKey, [["d", QUALITY_PREFIX + ROOM], ["s", serverId]], { v: 1, bitrateKbps: "high" }, now() + 9);
await until(() => (policy.health().rejected.content ?? 0) >= 1, "malformed rejected");
assert.equal(audio.effectiveEncode("d2z").bitrate, 32000);
console.log("QUALITY_PROBE_STEP malformed content rejected | bitrate stays 32000");

quality(adminKey, ROOM, { bitrateKbps: 3, stereo: true, fec: true }, now() + 10);
await until(() => audio.effectiveEncode("d2z").bitrate === 8000, "clamp low");
quality(adminKey, ROOM, { bitrateKbps: 9000, stereo: true, fec: true }, now() + 11);
await until(() => audio.effectiveEncode("d2z").bitrate === 510000, "clamp high");
console.log("QUALITY_PROBE_STEP bitrate clamped to the schema range 8 to 510 kbit/s");

roles(ownerKey, [], [mod], now() + 12);
await until(() => audio.effectiveEncode("d2z").bitrate === 64000, "admin demoted, owner policy back");
e = line("admin removed from roles, falls back to the owner's policy");
assert.deepEqual([e.bitrate, e.forceMono, e.fec], [64000, true, false]);
roles(ownerKey, [admin], [mod], now() + 13);
await until(() => audio.effectiveEncode("d2z").bitrate === 510000, "admin restored");

audio.patch({ roomPolicyApplyTo: "both" });
e = line("applyTo both", "z2d");
assert.deepEqual([e.bitrate, e.source.bitrate], [510000, "policy"]);
audio.patch({ roomPolicyApplyTo: "off" });
e = line("applyTo off", "d2z");
assert.deepEqual([e.bitrate, e.source.bitrate], [128000, "discord-limit"]);
audio.patch({ roomPolicyApplyTo: "zellous" });

quality(ownerKey, ROOM, { bitrateKbps: 48, stereo: false, fec: true }, now() + 20);
quality(adminKey, ROOM, { bitrateKbps: 48, stereo: false, fec: true }, now() + 19);
await until(() => audio.effectiveEncode("d2z").bitrate === 48000, "policy 48");
const stereoSource = Buffer.alloc(3840);
for (let i = 0; i < 960; i += 1) { stereoSource.writeInt16LE(Math.round(Math.sin(i * 0.05) * 9000), i * 4); stereoSource.writeInt16LE(Math.round(Math.sin(i * 0.11) * 9000), i * 4 + 2); }
const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
const packets = []; for (let i = 0; i < 40; i += 1) packets.push(Buffer.from(encoder.encode(stereoSource, 960)));
const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
const outputs = [];
const probe = new OpusMixer((opus) => outputs.push(Buffer.from(decoder.decode(opus))), 20, 0, 15000, null, audio, "d2z");
for (const packet of packets) { probe.push("a", packet); probe.tick(); }
const encoderState = probe.counters().encoder;
const last = outputs[outputs.length - 1];
let different = 0; for (let i = 0; i < last.length; i += 4) if (Math.abs(last.readInt16LE(i) - last.readInt16LE(i + 2)) > 40) different += 1;
console.log("QUALITY_PROBE_STEP mixer encoder under policy | bitrate " + String(encoderState.bitrate) + " mono " + String(encoderState.mono) + " fec " + String(encoderState.fec) + " | channels differing in the last frame " + String(different) + " of 960");
assert.deepEqual([encoderState.bitrate, encoderState.mono, encoderState.fec], [48000, true, true]);
assert.ok(different < 40, "mono policy still produced stereo");
probe.stop();

quality(ownerKey, ROOM, { clear: true }, now() + 30);
quality(adminKey, ROOM, { clear: true }, now() + 29);
await until(() => audio.effectiveEncode("d2z").source.bitrate !== "policy", "clear falls back");
e = line("owner clear event, config fallback again");
assert.deepEqual([e.bitrate, e.source.bitrate, e.forceMono, e.fec], [128000, "discord-limit", false, true]);

quality(ownerKey, ROOM, { bitrateKbps: 96, stereo: true, fec: true }, now() + 40);
await until(() => audio.effectiveEncode("d2z").bitrate === 96000, "policy again");
currentRoom = OTHER;
await until(() => audio.effectiveEncode("d2z").source.bitrate !== "policy", "other room has no policy");
console.log("QUALITY_PROBE_STEP bridge in a room without a policy | config fallback, bitrate " + String(audio.effectiveEncode("d2z").bitrate));
currentRoom = ROOM;
await until(() => audio.effectiveEncode("d2z").bitrate === 96000, "back to the policy room");

const served = await (await fetch("http://127.0.0.1:" + String(health.port_()) + "/audio-settings")).json();
assert.equal(served.policy.bitrateKbps, 96);
assert.equal(served.effective.discordToZellous.source.bitrate, "policy");
console.log("QUALITY_PROBE_STEP /audio-settings shows policy " + JSON.stringify(served.policy) + " and effective " + JSON.stringify(served.effective.discordToZellous));
const text = audio.samples().concat(policy.samples()).filter((s) => /policy|effective/.test(s.name)).map((s) => s.name + "=" + String(s.value)).join(" ");
console.log("QUALITY_PROBE_METRICS " + text);
console.log("QUALITY_PROBE_HEALTH " + JSON.stringify(policy.health()));
policy.stop(); d2z.stop(); z2d.stop(); await health.stop(); client.close(); writer.close(); server.close();
console.log("QUALITY_POLICY_PROBE_PASS");
process.exit(0);
