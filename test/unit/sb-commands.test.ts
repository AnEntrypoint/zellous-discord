import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { SoundboardBoard } from "../../src/soundboard/board.js";
import { closestNames, SbCommands, type SbInteraction, type SbOptions } from "../../src/soundboard/commands.js";
import { ClipPlayer } from "../../src/soundboard/player.js";
import { radioStatusText, RadioCommand } from "../../src/radio/command.js";
import { registerSbCommands } from "../../src/soundboard/register.js";
import { RolesView } from "../../src/radio/schema.js";
import { AlertEngine } from "../../src/alerts.js";
import type { RadioSnapshot } from "../../src/radio/controller.js";

const ownerKey = generateSecretKey();
const serverId = getPublicKey(ownerKey) + ":s";
const aKey = generateSecretKey();
const bKey = generateSecretKey();
const clip = (id: string, name: string, allow = "all") => ({ id, name, url: "https://blob.example/" + id, sha256: "c".repeat(64), bytes: 10, durMs: 500, order: 0, allow });

function rig(inVoice = true) {
  const board = new SoundboardBoard({ subscribe: () => null }, serverId, new RolesView(serverId));
  const send = (key: Uint8Array, clips: object[]) => board.observe(finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-soundboard:" + serverId]], content: JSON.stringify({ v: 1, clips }) }, key));
  const player = new ClipPlayer({ push: () => true, drop: () => undefined });
  const commands = new SbCommands(board, { check: () => inVoice ? { ok: true as const, channel: "c" } : { ok: false as const, reason: "NOT_IN_VOICE" } }, player, { info: () => undefined, warn: () => undefined }, { binary: "unused", allowPrivate: false, cooldownMs: 0, fetchTimeoutMs: 100 } as SbOptions);
  return { board, send, player, commands };
}

function interaction(sub: string, text = "", page: number | null = null, name = "sb") {
  const calls: Array<[string, string]> = [];
  const value: SbInteraction = {
    commandName: name,
    user: { id: "100000000000000001" },
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    options: { getSubcommand: () => sub, getString: () => text, getInteger: () => page, getFocused: () => text },
    reply: async (options) => { calls.push(["reply", options.content]); },
    deferReply: async (options) => { calls.push(["defer", String(options.flags)]); },
    editReply: async (options) => { calls.push(["edit", options.content]); },
    followUp: async (options) => { calls.push(["followUp", options.content]); },
    respond: async () => undefined
  };
  return { value, calls };
}

test("the list is paged by name and ids show only where two clips share a name", () => {
  const { send, commands } = rig();
  send(aKey, Array.from({ length: 22 }, (_, index) => clip("id" + String(index), "Clip " + String(index).padStart(2, "0"))));
  send(bKey, [clip("zzz", "Clip 00"), clip("secret", "Secret", "admins")]);
  const first = commands.listText("1", 1);
  assert.match(first, /page 1 of 2 .*page:2/);
  assert.match(first, /- Clip 01 \(0\.5s\)\n/);
  assert.match(first, /Clip 00 \(0\.5s, by [0-9a-f]{8}\)/);
  assert.ok(!first.includes("id1"));
  assert.match(commands.listText("1", 99), /page 2 of 2[\s\S]*Secret \(0\.5s\) restricted/);
  const choices = commands.choices("1", "clip 0");
  assert.equal(choices.find((choice) => choice.value === "Clip 01")?.name, "Clip 01 · 0.5s");
  assert.equal(choices.filter((choice) => /^[0-9a-f]{8}:/.test(choice.value)).length, 2);
});

test("an unknown clip suggests the closest names", async () => {
  const { send, commands } = rig();
  send(aKey, [clip("a", "Airhorn"), clip("b", "Drumroll")]);
  assert.deepEqual(closestNames("airhron", ["Airhorn", "Drumroll"]), ["Airhorn"]);
  assert.deepEqual(closestNames("zzzzzzzz", ["Airhorn"]), []);
  assert.equal(await commands.play("1", "drum rol"), "No such clip. Did you mean **Drumroll**?");
  assert.equal(await commands.play("1", "qqqqqqqq"), "No such clip. See /sb list.");
});

test("play defers before working and a refusal is never announced; stop and help answer privately", async () => {
  const { send, commands, player } = rig();
  send(aKey, [clip("a", "Airhorn")]);
  const miss = interaction("play", "nothing like it");
  await commands.handle(miss.value);
  assert.deepEqual(miss.calls.map((call) => call[0]), ["defer", "edit"]);
  const idle = interaction("stop");
  await commands.handle(idle.value);
  assert.deepEqual(idle.calls, [["reply", "Nothing is playing."]]);
  void player.play(Buffer.alloc(3840 * 50));
  const stop = interaction("stop");
  await commands.handle(stop.value);
  assert.deepEqual(stop.calls, [["reply", "Stopped."]]);
  assert.equal(player.busy(), false);
  const help = interaction("help");
  await commands.handle(help.value);
  assert.match(help.calls[0][1], /\/sb stop[\s\S]*\/radio status/);
  const outside = rig(false);
  const refused = interaction("stop");
  await outside.commands.handle(refused.value);
  assert.match(refused.calls[0][1], /Join the bridged/);
});

test("radio status names the station, whether it is on and the last error without addresses", async () => {
  const base: RadioSnapshot = { state: "failed", decoder: { configured: "ffmpeg", found: true, path: null }, room: "r", config: { on: true, name: "Night FM", volume: 1, urlHost: "x", signer: "s" }, failures: 3, restarts: 0, lastError: "exit: http://user:pw@radio.example/stream refused", framesPlayed: 0, queuedMs: 0, playingSinceMs: null, configuredOn: 1, invalidConfigs: 0 };
  const text = radioStatusText(base);
  assert.match(text, /Night FM[\s\S]*Switched on, stopped after repeated failures[\s\S]*Last error: exit: \(address\) refused/);
  assert.ok(!text.includes("radio.example"));
  assert.match(radioStatusText({ ...base, config: null, configuredOn: 0, lastError: null }), /No station is set/);
  const asked = interaction("status", "", null, "radio");
  await new RadioCommand(() => base).handle(asked.value);
  assert.equal(asked.calls[0][0], "reply");
});

test("both commands are registered and a failed registration raises one alert until it clears", async () => {
  const posted: string[] = [];
  const result = await registerSbCommands("t", "g", (async (_token: string, method: string, _path: string, body?: { name?: string }) => { if (method === "POST") posted.push(String(body?.name)); return { id: "100000000000000009" }; }) as never);
  assert.equal(result.registered, true);
  assert.deepEqual(posted, ["sb", "radio"]);
  const engine = new AlertEngine();
  engine.record({ at: 1000, values: { "sb.commands_registered": 0 } });
  assert.deepEqual(engine.evaluate(1000).opened, ["sb_commands_unregistered"]);
  engine.record({ at: 2000, values: { "sb.commands_registered": 0 } });
  assert.deepEqual(engine.evaluate(2000).opened, []);
  engine.record({ at: 3000, values: { "sb.commands_registered": 1 } });
  assert.deepEqual(engine.evaluate(3000).resolved, ["sb_commands_unregistered"]);
});
