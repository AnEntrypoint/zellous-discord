import assert from "node:assert/strict";

const base = process.env.ZDBRIDGE_HEALTH_URL ?? "http://127.0.0.1:8789";
const windowMs = Number(process.env.VOICE_WITNESS_MS ?? 20000);

export function assertInjectedTone(before, after, hz) {
  const tone = after.voiceAudio?.testTone;
  assert.ok(tone?.enabled === true, "the test tone injector is not enabled on the service");
  assert.ok(Math.abs(tone.hz - hz) <= 1, "the service injects " + String(tone?.hz) + " Hz, not " + String(hz));
  assert.ok(tone.frames > (before.voiceAudio?.testTone?.frames ?? 0), "the injector sent no tone frames during the window");
  const output = after.voiceAudio?.discordToZellous?.output;
  assert.ok(typeof output?.probeRatio === "number" && output.probeRatio >= 0.2, "the Discord to Zellous output carries too little of the injected " + String(hz) + " Hz (probe ratio " + String(output?.probeRatio) + ")");
  const source = Object.values(after.voiceAudio.discordToZellous.perSource ?? {}).find(function(item) { return item.synthetic === true; });
  assert.ok(source && source.dominantHz !== null && Math.abs(source.dominantHz - hz) <= hz * 0.05, "the injected source decodes to " + String(source?.dominantHz) + " Hz, not " + String(hz));
  assert.ok((after.voiceAudio.discordToZellous.syntheticFramesOut ?? 0) > (before.voiceAudio?.discordToZellous?.syntheticFramesOut ?? 0), "no synthetic frame left the Discord to Zellous mixer");
}

export function assertVoiceWitness(before, after, humans) {
  assert.ok(Array.isArray(after.voiceSessions), "health does not report voice sessions");
  assert.ok(humans.discord || humans.zellous, "NO_HUMAN_IN_VOICE");
  if (humans.discord) {
    assert.ok(after.voiceSessions.some(function(session) { return session.discordHumanCount > 0; }), "a Discord join started no bot session");
    assert.equal(after.zellousVoiceBridge?.connected, true, "a Discord join did not start the Discord bridge participant in the Zellous room");
  }
  if (humans.zellous) assert.ok(after.voiceSessions.some(function(session) { return session.zellousHumanCount > 0; }), "a Zellous join started no bot in the Discord channel");
  if (humans.discord) assert.ok(after.voiceDiscordToZellousFrames - before.voiceDiscordToZellousFrames > 0, "no Discord to Zellous frame crossed during the window");
  if (humans.zellous) assert.ok(after.voiceZellousToDiscordFrames - before.voiceZellousToDiscordFrames > 0, "no Zellous to Discord frame crossed during the window");
  if (humans.discord) assert.ok(after.voiceDiscordToZellousAudible - before.voiceDiscordToZellousAudible > 0, "no decoded Discord to Zellous audio energy during the window");
  if (humans.zellous) assert.ok(after.voiceZellousToDiscordAudible - before.voiceZellousToDiscordAudible > 0, "no decoded Zellous to Discord audio energy during the window");
  assert.ok(after.voiceReflectionComplete !== true || after.voiceReadinessReason === "VOICE_AUDIO_PROVEN", "voiceReflectionComplete is true but the readiness reason is " + String(after.voiceReadinessReason));
  assert.ok(after.voiceReflectionComplete !== false || after.voiceReadinessReason !== "VOICE_AUDIO_PROVEN", "the readiness reason reports proven audio while voiceReflectionComplete is false");
  if (humans.zellous) {
    const played = Object.values(after.voiceAudio?.discordPlayed ?? {});
    const beforePlayed = Object.values(before.voiceAudio?.discordPlayed ?? {});
    const grown = played.reduce(function(sum, item) { return sum + item.audible; }, 0) - beforePlayed.reduce(function(sum, item) { return sum + item.audible; }, 0);
    assert.ok(grown > 0, "the Discord player consumed no audible decoded audio during the window");
    const toneHz = Number(process.env.VOICE_WITNESS_TONE_HZ ?? 0);
    if (toneHz > 0) assert.ok(played.some(function(item) { return typeof item.probeRatio === "number" && item.probeRatio >= 0.2; }), "the Discord-bound audio does not carry the " + String(toneHz) + " Hz tone (service needs VOICE_PROBE_HZ=" + String(toneHz) + "): " + JSON.stringify(played.map(function(item) { return [item.dominantHz, item.probeRatio]; })));
  }
  if (humans.zellous) assert.ok(Object.values(after.voiceAudio?.playerStatus ?? {}).some(function(status) { return status === "playing" || status === "buffering"; }), "the Discord audio player is not playing");
}

function selfTest() {
  const toneBefore = { voiceAudio: { testTone: { frames: 0 }, discordToZellous: { syntheticFramesOut: 0 } } };
  const toneAfter = { voiceAudio: { testTone: { enabled: true, hz: 600, frames: 100 }, discordToZellous: { syntheticFramesOut: 100, output: { dominantHz: 630, probeRatio: 0.6 }, perSource: { "test-ton": { synthetic: true, dominantHz: 598 } } } } };
  assertInjectedTone(toneBefore, toneAfter, 600);
  const toneCases = [
    [{ ...toneAfter, voiceAudio: { ...toneAfter.voiceAudio, testTone: { enabled: false, hz: 600, frames: 100 } } }, "a disabled injector did not fail"],
    [{ ...toneAfter, voiceAudio: { ...toneAfter.voiceAudio, discordToZellous: { syntheticFramesOut: 100, output: { dominantHz: 900, probeRatio: 0.01 }, perSource: { "test-ton": { synthetic: true, dominantHz: 598 } } } } }, "a missing tone in the output did not fail"],
    [{ ...toneAfter, voiceAudio: { ...toneAfter.voiceAudio, discordToZellous: { syntheticFramesOut: 100, output: { dominantHz: 630, probeRatio: 0.6 }, perSource: { "test-ton": { synthetic: true, dominantHz: 900 } } } } }, "a wrong injected source frequency did not fail"],
    [{ ...toneAfter, voiceAudio: { ...toneAfter.voiceAudio, testTone: { enabled: true, hz: 600, frames: 0 } } }, "no injected frames did not fail"]
  ];
  for (const [after, label] of toneCases) { let threw = false; try { assertInjectedTone(toneBefore, after, 600); } catch { threw = true; } assert.ok(threw, label); }
  const session = { discordHumanCount: 1, zellousHumanCount: 1 };
  const good = { voiceSessions: [session], zellousVoiceBridge: { connected: true }, voiceDiscordToZellousFrames: 50, voiceZellousToDiscordFrames: 90, voiceDiscordToZellousAudible: 40, voiceZellousToDiscordAudible: 80, voiceReflectionComplete: true, voiceReadinessReason: "VOICE_AUDIO_PROVEN", voiceAudio: { playerStatus: { "voice-bot-1": "playing" }, discordPlayed: { "voice-bot-1": { audible: 80, dominantHz: 440 } } } };
  const start = { voiceDiscordToZellousFrames: 0, voiceZellousToDiscordFrames: 0, voiceDiscordToZellousAudible: 0, voiceZellousToDiscordAudible: 0, voiceAudio: { discordPlayed: { "voice-bot-1": { audible: 0, dominantHz: null } } } };
  const both = { discord: true, zellous: true };
  assertVoiceWitness(start, good, both);
  const cases = [
    [start, { ...good, voiceSessions: [] }, both, "Discord join with no bot did not fail"],
    [start, { ...good, zellousVoiceBridge: { connected: false } }, both, "Discord join without the bridge participant did not fail"],
    [start, { ...good, voiceSessions: [{ discordHumanCount: 1, zellousHumanCount: 0 }] }, both, "Zellous join with no bot did not fail"],
    [{ ...start, voiceDiscordToZellousFrames: 50 }, good, both, "no Discord to Zellous frames did not fail"],
    [{ ...start, voiceZellousToDiscordFrames: 90 }, good, both, "no Zellous to Discord frames did not fail"],
    [{ ...start, voiceDiscordToZellousAudible: 40 }, good, both, "silent Discord to Zellous frames did not fail"],
    [{ ...start, voiceZellousToDiscordAudible: 80 }, good, both, "silent Zellous to Discord frames did not fail"],
    [start, { ...good, voiceAudio: { playerStatus: { "voice-bot-1": "idle" } } }, both, "an idle Discord player did not fail"],
    [start, { ...good, voiceReadinessReason: "UNINITIALIZED" }, both, "complete with the wrong reason did not fail"],
    [start, { ...good, voiceAudio: { ...good.voiceAudio, discordPlayed: { "voice-bot-1": { audible: 0, dominantHz: null } } } }, both, "a silent Discord player did not fail"],
    [start, good, { discord: false, zellous: false }, "no human did not fail"]
  ];
  for (const [a, b, humans, label] of cases) {
    let threw = false;
    try { assertVoiceWitness(a, b, humans); } catch { threw = true; }
    assert.ok(threw, label);
  }
  console.log("VOICE_WITNESS_SELF_TEST_PASS cases=" + String(cases.length + 1));
}

async function health() {
  return await (await fetch(base + "/health", { signal: AbortSignal.timeout(10000) })).json();
}

async function live() {
  const before = await health();
  const humans = { discord: before.voiceSessions.some(function(session) { return session.discordHumanCount > 0; }), zellous: before.voiceSessions.some(function(session) { return session.zellousHumanCount > 0; }) };
  if (!humans.discord && !humans.zellous) {
    console.log("VOICE_WITNESS_NO_HUMAN sessions=0 reason=no human is in a mapped voice room; join on either side and rerun");
    process.exit(2);
  }
  await new Promise(function(resolve) { setTimeout(resolve, windowMs); });
  const after = await health();
  assertVoiceWitness(before, after, humans);
  const injectedHz = Number(process.env.VOICE_WITNESS_INJECTED_HZ ?? 0);
  if (injectedHz > 0) assertInjectedTone(before, after, injectedHz);
  console.log("VOICE_WITNESS_PASS discordToZellous=" + String(after.voiceDiscordToZellousFrames - before.voiceDiscordToZellousFrames) + " zellousToDiscord=" + String(after.voiceZellousToDiscordFrames - before.voiceZellousToDiscordFrames) + " windowMs=" + String(windowMs) + " bridgeConnected=" + String(after.zellousVoiceBridge?.connected) + " hub=" + String(after.zellousVoiceBridge?.hub) + " hubIsBridge=" + String(after.zellousVoiceBridge?.hubIsBridge) + " discordPlayedHz=" + JSON.stringify(Object.values(after.voiceAudio?.discordPlayed ?? {}).map(function(item) { return item.dominantHz; })) + " injectedOutputHz=" + String(after.voiceAudio?.discordToZellous?.output?.dominantHz) + (injectedHz > 0 ? " injected=" + String(injectedHz) : ""));
}

if (process.argv.includes("--self-test")) selfTest();
else await live();
