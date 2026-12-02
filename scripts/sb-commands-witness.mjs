import assert from "node:assert/strict";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

const WANTED = { sb: ["list", "play", "stop", "help"], radio: ["status"] };

function judge(result) {
  for (const [name, subs] of Object.entries(WANTED)) assert.deepEqual(result.commands[name], subs, "the guild does not hold /" + name + " with " + subs.join(", "));
  assert.ok(result.listPaged, "the guild's /sb list has no page option");
  assert.ok(result.autocomplete, "the guild's /sb play does not autocomplete");
  assert.ok(result.registered, "the live service does not report the commands as registered");
  assert.match(result.help, /\/sb stop[\s\S]*\/radio status/, "help text is incomplete");
  assert.match(result.list, /page 1 of|soundboard is empty/, "list is not paged");
  assert.ok(!/\[[^\]]*\]/.test(result.list), "the list still shows bracketed ids");
  assert.match(result.stop, /Join the bridged voice channel/, "stop from outside voice was not refused");
  assert.match(result.unknown, /Join the bridged voice channel/, "play from outside voice was not refused");
  assert.match(result.radio, /Station|station/, "radio status says nothing about a station");
}

const good = { commands: { sb: WANTED.sb, radio: WANTED.radio }, listPaged: true, autocomplete: true, registered: true, help: "/sb stop /radio status", list: "Clips, page 1 of 1.", stop: "Join the bridged voice channel first.", unknown: "Join the bridged voice channel first.", radio: "No station is set." };

if (process.argv.includes("--self-test")) {
  judge(good);
  for (const bad of [{ commands: { sb: ["list", "play"], radio: WANTED.radio } }, { registered: false }, { list: "- Beep [beep]" }, { stop: "Stopped." }, { listPaged: false }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("SB_COMMANDS_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ownerHex, resolveServerId } = await import("../dist/identity.js");
const { SoundboardBoard } = await import("../dist/soundboard/board.js");
const { SbCommands } = await import("../dist/soundboard/commands.js");
const { ClipPlayer } = await import("../dist/soundboard/player.js");
const { radioStatusText } = await import("../dist/radio/command.js");
const { RolesView } = await import("../dist/radio/schema.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");
const { SimplePool } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");

useWebSocketImplementation(globalThis.WebSocket);
const config = loadConfigFromEnvFile();
const rest = createDiscordRequest(config);
const serverId = resolveServerId(config, ownerHex(config));
const app = await rest("GET", "/oauth2/applications/@me");
const listed = await rest("GET", "/applications/" + app.id + "/guilds/" + config.discordGuildId + "/commands");
const commands = {};
for (const name of Object.keys(WANTED)) commands[name] = (listed.find((command) => command.name === name)?.options ?? []).map((option) => option.name);
const sbLive = listed.find((command) => command.name === "sb");
const health = await (await fetch("http://127.0.0.1:" + String(config.healthPort) + "/health", { signal: AbortSignal.timeout(8000) })).json();

const pool = new SimplePool();
const roles = new RolesView(serverId);
const board = new SoundboardBoard({ subscribe: (_id, filters, onEvent) => { for (const filter of filters) pool.subscribeMany(config.nostrRelays, filter, { onevent: onEvent }); } }, serverId, roles);
board.start();
await sleep(8000);
const handler = new SbCommands(board, { check: () => ({ ok: false, reason: "NOT_IN_VOICE" }) }, new ClipPlayer({ push: () => true, drop: () => undefined }), { info: () => undefined, warn: () => undefined }, { binary: config.radioFfmpeg, allowPrivate: false, cooldownMs: 0, fetchTimeoutMs: 5000, senderPubkey: getPublicKey(generateSecretKey()) });
async function ask(sub, clip) {
  const out = [];
  await handler.handle({ commandName: "sb", user: { id: "100000000000000001" }, isChatInputCommand: () => true, isAutocomplete: () => false, options: { getSubcommand: () => sub, getString: () => clip, getInteger: () => null, getFocused: () => "" }, reply: async (options) => { out.push(options.content); }, deferReply: async () => undefined, editReply: async (options) => { out.push(options.content); }, followUp: async () => { out.push("ANNOUNCED"); }, respond: async () => undefined });
  return out.join(" | ");
}
const snapshot = health.radio;
const result = { commands, listPaged: Boolean(sbLive?.options?.find((option) => option.name === "list")?.options?.some((option) => option.name === "page")), autocomplete: Boolean(sbLive?.options?.find((option) => option.name === "play")?.options?.[0]?.autocomplete), registered: health.soundboard?.registration?.registered === true, help: await ask("help"), list: await ask("list"), stop: await ask("stop"), unknown: await ask("play", "zdbtest-no-such-clip"), radio: radioStatusText(snapshot) };
console.log("SB_COMMANDS_EVIDENCE " + JSON.stringify({ commands, boardClips: board.clips().length, list: result.list.slice(0, 200), radio: result.radio, humanInteractions: health.metrics?.["sb.interactions"] ?? null }));
judge(result);
console.log("SB_COMMANDS_WITNESS_PASS live registration and live board; nothing was posted or played");
pool.destroy();
process.exit(0);
