import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpusScript from "opusscript";
import { AUDIO_SETTINGS, AudioSettings, settingEnvName } from "../../src/voice/audio-settings.js";
import { OpusMixer } from "../../src/voice/mixer.js";
import { HealthServer } from "../../src/health.js";
import { Metrics } from "../../src/observability.js";

function tone(frames: number, amplitude: number): Buffer[] {
  const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const out: Buffer[] = [];
  let phase = 0;
  for (let frame = 0; frame < frames; frame += 1) {
    const pcm = Buffer.alloc(3840);
    for (let i = 0; i < 960; i += 1) { phase += (2 * Math.PI * 440) / 48000; const s = Math.round(Math.sin(phase) * amplitude + Math.sin(phase * 7.3) * amplitude * 0.3); pcm.writeInt16LE(s, i * 4); pcm.writeInt16LE(s, i * 4 + 2); }
    out.push(Buffer.from(encoder.encode(pcm, 960)));
  }
  encoder.delete();
  return out;
}

test("every setting has a default inside its own range and an environment name", () => {
  const settings = new AudioSettings(null);
  for (const def of AUDIO_SETTINGS) {
    assert.equal(settings.get(def.key), def.default);
    if (def.type === "int" || def.type === "float") assert.ok(def.zeroMeansFollow === true || (Number(def.default) >= Number(def.min) && Number(def.default) <= Number(def.max)), def.key);
    assert.match(settingEnvName(def.key), /^AUDIO_[A-Z0-9_]+$/);
  }
  assert.equal(settingEnvName("opusBitrateDiscordToZellous"), "AUDIO_OPUS_BITRATE_DISCORD_TO_ZELLOUS");
  assert.equal(settings.num("opusComplexity"), 10);
  assert.equal(settings.bool("opusFec"), true);
  assert.equal(settings.bool("opusDtx"), false);
});

test("patch validates type, range, enum and cross rules and applies nothing when any value is bad", () => {
  const settings = new AudioSettings(null);
  assert.equal(settings.patch({ opusComplexity: 11 }).ok, false);
  assert.equal(settings.patch({ opusBitrateZellousToDiscord: 5000 }).ok, false);
  assert.equal(settings.patch({ opusBitrateZellousToDiscord: 0 }).ok, true);
  assert.equal(settings.patch({ opusSignal: "loud" }).ok, false);
  assert.equal(settings.patch({ opusFec: "maybe" }).ok, false);
  assert.equal(settings.patch({ queueFrames: 1.5 }).ok, false);
  assert.equal(settings.patch({ nonsense: 1 }).ok, false);
  assert.equal(settings.patch({ limiterKnee: 30000 }).ok, false);
  assert.equal(settings.patch({ prebufferFrames: 13 }).ok, false);
  const before = settings.version;
  const mixed = settings.patch({ opusComplexity: 8, opusBitrateDiscordToZellous: 99999999 });
  assert.equal(mixed.ok, false);
  assert.equal(settings.num("opusComplexity"), 10);
  assert.equal(settings.version, before);
  const good = settings.patch({ opusComplexity: 8, opusBitrateDiscordToZellous: "128000", opusFec: "false", opusSignal: "voice", limiterKnee: 20000, limiterCeiling: 26000, limiterOutput: 30000 });
  assert.equal(good.ok, true, good.errors.join(";"));
  assert.deepEqual(good.changed.sort(), ["limiterCeiling", "limiterKnee", "limiterOutput", "opusBitrateDiscordToZellous", "opusComplexity", "opusFec", "opusSignal"]);
  assert.equal(settings.num("opusBitrateDiscordToZellous"), 128000);
  assert.equal(settings.bool("opusFec"), false);
  assert.ok(settings.version > before);
});

test("settings persist at mode 600, survive a reload, reset one or all, and a corrupt file is ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "audio-settings-"));
  const path = join(dir, "audio-settings.json");
  const first = new AudioSettings(path);
  first.patch({ opusComplexity: 6, radioGain: 1.5, clipGain: 0.5 });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const second = new AudioSettings(path);
  assert.equal(second.num("opusComplexity"), 6);
  assert.equal(second.num("radioGain"), 1.5);
  assert.deepEqual(second.health().overridden, ["opusComplexity", "radioGain", "clipGain"]);
  assert.equal(second.reset(["radioGain"]).ok, true);
  assert.equal(second.num("radioGain"), 1);
  assert.equal(new AudioSettings(path).num("opusComplexity"), 6);
  assert.equal(second.reset().ok, true);
  assert.equal(second.num("opusComplexity"), 10);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).values, {});
  assert.equal(second.reset(["nonsense"]).ok, false);
  const bad = join(dir, "bad.json");
  writeFileSync(bad, "{ not json");
  assert.equal(new AudioSettings(bad).num("opusComplexity"), 10);
});

test("environment values override defaults, an invalid one fails startup, and a runtime patch beats the environment", () => {
  const settings = new AudioSettings(null, { AUDIO_OPUS_COMPLEXITY: "7", AUDIO_LIMITER_KNEE: "22000" }, { agcTargetRms: 3000 });
  assert.equal(settings.num("opusComplexity"), 7);
  assert.equal(settings.num("agcTargetRms"), 3000);
  assert.equal(settings.describe().find((row) => row.key === "opusComplexity")?.source, "env");
  settings.patch({ opusComplexity: 9 });
  assert.equal(settings.describe().find((row) => row.key === "opusComplexity")?.source, "runtime");
  settings.reset(["opusComplexity"]);
  assert.equal(settings.num("opusComplexity"), 7);
  assert.throws(() => new AudioSettings(null, { AUDIO_OPUS_COMPLEXITY: "99" }), /AUDIO_OPUS_COMPLEXITY/);
  assert.throws(() => new AudioSettings(null, { AUDIO_LIMITER_KNEE: "31000" }), /limiterKnee/);
});

test("zero follows the Discord bitrate limit and an explicit bitrate wins, both clamped", () => {
  const settings = new AudioSettings(null);
  assert.equal(settings.effectiveBitrate("d2z"), 96000);
  settings.setDiscordLimits(15500, 128000);
  assert.equal(settings.effectiveBitrate("d2z"), 128000);
  assert.equal(settings.effectiveBitrate("z2d"), 128000);
  settings.patch({ opusBitrateZellousToDiscord: 64000 });
  assert.equal(settings.effectiveBitrate("z2d"), 64000);
  assert.equal(settings.effectiveBitrate("d2z"), 128000);
  const health = settings.health() as { discordChannelBitrate: number; discordBitrateLimit: number };
  assert.equal(health.discordChannelBitrate, 15500);
  assert.equal(health.discordBitrateLimit, 128000);
});

test("metrics list every setting and the effective bitrates", () => {
  const names = new AudioSettings(null).samples().map((sample) => sample.name);
  for (const def of AUDIO_SETTINGS) assert.ok(names.includes("audio.setting." + def.key.replace(/([A-Z])/g, "_$1").toLowerCase()), def.key);
  assert.ok(names.includes("audio.opus_bitrate_effective_discord_to_zellous"));
});

function runMixer(settings: AudioSettings, direction: "d2z" | "z2d", packets: Buffer[]): { sizes: number[]; mixer: OpusMixer } {
  const sizes: number[] = [];
  const mixer = new OpusMixer((opus) => { sizes.push(opus.length); }, 20, 0, 15000, null, settings, direction);
  for (const packet of packets) { mixer.push("a", packet); (mixer as unknown as { tick(): void }).tick(); }
  mixer.stop();
  return { sizes: sizes.slice(40), mixer };
}

test("the encoder bitrate follows the setting at runtime and stays under it with constrained variable bitrate", () => {
  const packets = tone(150, 9000);
  const settings = new AudioSettings(null);
  settings.patch({ opusBitrateDiscordToZellous: 24000, agcTargetRms: 0 });
  const low = runMixer(settings, "d2z", packets);
  settings.patch({ opusBitrateDiscordToZellous: 192000 });
  const high = runMixer(settings, "d2z", packets);
  const average = (sizes: number[]) => (sizes.reduce((a, b) => a + b, 0) / sizes.length) * 8 * 50;
  assert.ok(average(low.sizes) <= 24000 * 1.2, "low " + String(average(low.sizes)));
  assert.ok(average(high.sizes) > average(low.sizes) * 3, "high " + String(average(high.sizes)));
  assert.equal(high.mixer.counters().encoder.bitrate, 192000);
  assert.equal(low.mixer.counters().encoder.bitrate, 24000);
});

test("a settings change reaches a running mixer on the next tick without restarting it", () => {
  const packets = tone(60, 9000);
  const settings = new AudioSettings(null);
  const sizes: number[] = [];
  const mixer = new OpusMixer((opus) => { sizes.push(opus.length); }, 20, 0, 15000, null, settings, "z2d");
  const tick = () => (mixer as unknown as { tick(): void }).tick();
  settings.patch({ opusBitrateZellousToDiscord: 16000 });
  for (const packet of packets.slice(0, 30)) { mixer.push("a", packet); tick(); }
  settings.patch({ opusBitrateZellousToDiscord: 256000 });
  for (const packet of packets.slice(30)) { mixer.push("a", packet); tick(); }
  const first = sizes.slice(5, 30).reduce((a, b) => a + b, 0) / 25;
  const second = sizes.slice(35).reduce((a, b) => a + b, 0) / (sizes.length - 35);
  assert.ok(second > first * 3, String(first) + " then " + String(second));
  settings.patch({ opusApplication: "voip" });
  mixer.push("a", packets[0]);
  tick();
  assert.equal(mixer.counters().encoder.rebuilds, 1);
  mixer.stop();
});

test("output gain, limiter ceiling, prebuffer and queue depth act on the mix", () => {
  const settings = new AudioSettings(null);
  const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
  const peak = (opus: Buffer) => { const pcm = decoder.decode(opus); let max = 0; for (let i = 0; i < pcm.length; i += 2) max = Math.max(max, Math.abs(pcm.readInt16LE(i))); return max; };
  const packets = tone(40, 6000);
  const run = (): number => { const peaks: number[] = []; const mixer = new OpusMixer((opus) => { peaks.push(peak(opus)); }, 20, 0, 15000, null, settings, "d2z"); for (const packet of packets) { mixer.push("a", packet); (mixer as unknown as { tick(): void }).tick(); } mixer.stop(); return Math.max(...peaks.slice(10)); };
  const flat = run();
  settings.patch({ outputGainDbDiscordToZellous: 6 });
  const louder = run();
  assert.ok(louder > flat * 1.7, String(flat) + " " + String(louder));
  settings.patch({ outputGainDbDiscordToZellous: 24, limiterKnee: 4000, limiterCeiling: 8000, limiterOutput: 9000 });
  const limited = run();
  assert.ok(limited < 10500, String(limited));
  settings.reset();
  settings.patch({ prebufferFrames: 5, queueFrames: 8 });
  const frames: number[] = [];
  const mixer = new OpusMixer((opus) => { frames.push(opus.length); }, 20, 0, 15000, null, settings, "d2z");
  const tick = () => (mixer as unknown as { tick(): void }).tick();
  for (let i = 0; i < 4; i += 1) { mixer.push("a", packets[i]); tick(); }
  assert.equal(frames.length, 0, "mixed before the prebuffer filled");
  mixer.push("a", packets[4]); tick();
  assert.equal(frames.length, 1);
  for (let i = 5; i < 30; i += 1) mixer.push("a", packets[i]);
  assert.ok(((mixer as unknown as { sources: Map<string, { pcm: Buffer }> }).sources.get("a")?.pcm.length ?? 0) <= 8 * 3840);
  mixer.stop();
  decoder.delete();
});

test("the localhost endpoint lists, patches and resets settings, rejects bad values and needs the token when set", async () => {
  const settings = new AudioSettings(null);
  const open = new HealthServer(0, new Metrics(), () => ({ status: "ok" }), () => ({ status: 200, body: {} }), { host: "127.0.0.1", authToken: null, audio: settings });
  await open.start();
  const base = "http://127.0.0.1:" + String(open.port_());
  const list = await (await fetch(base + "/audio-settings")).json() as { settings: Array<{ key: string }>; effectiveBitrate: { discordToZellous: number } };
  assert.equal(list.settings.length, AUDIO_SETTINGS.length);
  const patched = await fetch(base + "/audio-settings", { method: "POST", body: JSON.stringify({ set: { opusComplexity: 4, radioGain: 2 } }) });
  assert.equal(patched.status, 200);
  assert.equal(settings.num("opusComplexity"), 4);
  const bad = await fetch(base + "/audio-settings", { method: "POST", body: JSON.stringify({ set: { opusComplexity: 40 } }) });
  assert.equal(bad.status, 400);
  assert.match(JSON.stringify(await bad.json()), /opusComplexity must be at most 10/);
  assert.equal((await fetch(base + "/audio-settings", { method: "POST", body: "{nope" })).status, 400);
  assert.equal((await fetch(base + "/audio-settings", { method: "DELETE" })).status, 405);
  assert.equal((await fetch(base + "/audio-settings/reset", { method: "POST", body: JSON.stringify({ keys: ["radioGain"] }) })).status, 200);
  assert.equal(settings.num("radioGain"), 1);
  assert.equal((await fetch(base + "/audio-settings/reset", { method: "POST", body: "{}" })).status, 200);
  assert.equal(settings.num("opusComplexity"), 10);
  await open.stop();
  const locked = new HealthServer(0, new Metrics(), () => ({ status: "ok" }), () => ({ status: 200, body: {} }), { host: "127.0.0.1", authToken: "secret-token", audio: settings });
  await locked.start();
  const lockedBase = "http://127.0.0.1:" + String(locked.port_());
  assert.equal((await fetch(lockedBase + "/audio-settings")).status, 401);
  assert.equal((await fetch(lockedBase + "/audio-settings", { headers: { authorization: "Bearer secret-token" } })).status, 200);
  await locked.stop();
});
