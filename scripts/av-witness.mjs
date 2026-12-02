import assert from "node:assert/strict";

function judge(result) {
  assert.ok(result.audio.sentKbps >= 170 && result.audio.heardKbps >= 170 && result.audio.toBridgeKbps >= 170, "a chosen 192 kbps did not reach the other person and the bridge through the bridge hub");
  assert.ok(result.hubClaim.effectiveKbps === 192 && result.hubClaim.hubKbps === 510, "the bridge hub claims a ceiling it does not apply");
  assert.ok(result.camera.width === 1280 && result.camera.frames > 20 && result.camera.kbps > 50 && result.camera.kbps <= 750, "the chosen camera size and cap did not reach the viewer unchanged");
  assert.ok(result.lateViewer.frames > 20, "someone joining after the camera was on saw no picture");
  assert.ok(result.lowData.oneAsksWidth === 1280, "one viewer asking for low data shrank the picture for everyone");
  assert.ok(result.lowData.allAskWidth > 0 && result.lowData.allAskWidth <= 640 && result.lowData.backWidth === 1280, "low data asked by every viewer was not passed to the sender and lifted again");
  assert.ok(result.codec.warned && result.codec.frames > 20, "an unavailable codec was not reported or broke the picture");
  assert.ok(result.screen.frames > 5, "a screen share did not reach the viewer through the bridge hub");
  assert.ok(result.policy.underKbps > 0 && result.policy.underKbps <= 80 && result.policy.limitsKbps === 64 && result.policy.afterKbps >= 170, "the room quality policy did not cap what the bridge accepts, or did not lift");
  assert.ok(result.limits.hub === "bridge" && result.limits.videoRelays >= 1 && result.limits.discordVideo === false, "the published limits do not match what was measured");
}

if (process.argv.includes("--self-test")) {
  const good = { audio: { sentKbps: 192, heardKbps: 190, toBridgeKbps: 192 }, hubClaim: { effectiveKbps: 192, hubKbps: 510 }, camera: { width: 1280, frames: 90, kbps: 580 }, lateViewer: { frames: 60 }, lowData: { oneAsksWidth: 1280, allAskWidth: 426, backWidth: 1280 }, codec: { warned: true, frames: 40 }, screen: { frames: 20 }, policy: { underKbps: 62, limitsKbps: 64, afterKbps: 190 }, limits: { hub: "bridge", videoRelays: 2, discordVideo: false } };
  judge(good);
  for (const bad of [{ audio: { ...good.audio, heardKbps: 1 } }, { hubClaim: { effectiveKbps: 128, hubKbps: 128 } }, { camera: { ...good.camera, frames: 0 } }, { lateViewer: { frames: 0 } }, { lowData: { ...good.lowData, oneAsksWidth: 426 } }, { lowData: { ...good.lowData, allAskWidth: 1280 } }, { codec: { warned: false, frames: 40 } }, { screen: { frames: 0 } }, { policy: { ...good.policy, underKbps: 190 } }, { limits: { ...good.limits, discordVideo: true } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("AV_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

process.env.ZDBRIDGE_PROBE = "1";
process.env.RELAY_PUBLISH_GATE = "off";
const { mkdtempSync } = await import("node:fs");
const { resolve } = await import("node:path");
const { SimplePool } = await import("nostr-tools");
const { useWebSocketImplementation } = await import("nostr-tools/pool");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { ZellousVoiceBridge } = await import("../dist/voice/zellous.js");
const { voiceLimits } = await import("../dist/voice/limits.js");
const { startRig } = await import("./lib/av-rig.mjs");
useWebSocketImplementation(globalThis.WebSocket);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const rig = await startRig(resolve("."));
const pool = new SimplePool();
let bridge = null;
const result = {};
const note = (name, value) => { result[name] = value; console.log("AV_STEP " + name + " " + JSON.stringify(value)); };
try {
  const owner = generateSecretKey();
  const serverId = getPublicKey(owner) + ":av";
  const config = { ...loadConfigFromEnvFile(), nostrRelays: [rig.relayUrl], bridgeStateDir: mkdtempSync(rig.work + "/state-"), voiceStableHub: true, voiceKeepalive: true, voiceDiag: false };
  const quiet = { info: () => undefined, warn: () => undefined, error: (message) => console.log("AV_BRIDGE_ERROR " + message), child: () => quiet };
  const heard = new Map();
  bridge = new ZellousVoiceBridge(config, serverId, quiet, (peer, opus) => { heard.set(peer, (heard.get(peer) ?? 0) + opus.length); });
  await bridge.join("av");
  const join = async (name) => { const page = await rig.openPage(); page.key = await page.evaluate("rig.join(" + [rig.relayUrl, serverId, "av", name].map((value) => JSON.stringify(value)).join(",") + ")"); return page; };
  const rate = async (page, field, ms = 8000) => { const first = await page.evaluate("rig.stats()"); await sleep(ms); const second = await page.evaluate("rig.stats()"); return Math.round((second[field] - first[field]) * 8 / (second.at - first.at)); };
  const frames = async (page, ms = 6000) => { const first = await page.evaluate("rig.stats()"); await sleep(ms); const second = await page.evaluate("rig.stats()"); return { frames: second.framesDecoded - first.framesDecoded, width: second.width }; };
  const until = async (probe, ms = 45000) => { const deadline = Date.now() + ms; let value = await probe(); while (!value.done && Date.now() < deadline) { await sleep(2000); value = await probe(); } return value.value; };
  const set = (page, patch) => page.evaluate("rig.voice.setAudioSettings(" + JSON.stringify(patch) + "); 1");
  const sender = await join("A");
  const viewer = await join("C");
  await viewer.evaluate("rig.voice.setMuted(true); 1");
  await sleep(20000);
  await set(sender, { bitrateKbps: 192 });
  await sleep(10000);
  const before = heard.get(sender.key) ?? 0;
  const startedAt = Date.now();
  const heardKbps = await rate(viewer, "audioIn", 10000);
  const toBridgeKbps = Math.round(((heard.get(sender.key) ?? 0) - before) * 8 / (Date.now() - startedAt));
  note("audio", { sentKbps: await rate(sender, "audioOut", 5000), heardKbps, toBridgeKbps });
  const claim = (await sender.evaluate("rig.state()")).quality;
  note("hubClaim", { effectiveKbps: claim.effectiveKbps, hubKbps: claim.bitrateKbps });
  await set(sender, { cameraResolution: 720, cameraBitrateKbps: 600, cameraFps: 15 });
  await sender.evaluate("rig.voice.setCamera(true)");
  const shown = await until(async () => { const value = await frames(viewer); return { done: value.width === 1280 && value.frames > 20, value }; });
  note("camera", { ...shown, kbps: await rate(viewer, "videoIn") });
  const late = await join("L");
  await late.evaluate("rig.voice.setMuted(true); 1");
  note("lateViewer", await until(async () => { const value = await frames(late); return { done: value.frames > 20, value }; }));
  await set(viewer, { incomingVideo: "low" });
  await sleep(10000);
  const oneAsksWidth = (await frames(late)).width;
  await set(late, { incomingVideo: "low" });
  const allAskWidth = await until(async () => { const value = await frames(viewer); return { done: value.width > 0 && value.width <= 640, value: value.width }; });
  await set(viewer, { incomingVideo: "auto" });
  await set(late, { incomingVideo: "auto" });
  note("lowData", { oneAsksWidth, allAskWidth, backWidth: await until(async () => { const value = await frames(viewer); return { done: value.width === 1280, value: value.width }; }) });
  await set(sender, { videoCodec: "VP9" });
  await sleep(6000);
  const warnings = (await sender.evaluate("rig.state()")).warnings;
  note("codec", { warned: warnings.some((text) => text.includes("VP9")), frames: (await frames(viewer)).frames });
  await sender.evaluate("rig.voice.setCamera(false)");
  await sleep(4000);
  await set(sender, { videoCodec: "auto" });
  await sender.evaluate("rig.voice.setScreen(true)");
  note("screen", await until(async () => { const value = await frames(viewer); return { done: value.frames > 5, value }; }));
  await sender.evaluate("rig.voice.setScreen(false)");
  const roomId = bridge.ww.voice.roomId;
  const policy = async (content) => { await Promise.any(pool.publish([rig.relayUrl], finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-voice-quality:" + roomId], ["s", serverId]], content: JSON.stringify(content) }, owner))); };
  await policy({ v: 1, bitrateKbps: 64, stereo: true, fec: true, ts: Date.now() });
  await sleep(10000);
  const underKbps = await rate(sender, "audioOut", 8000);
  const view = voiceLimits({ discordTierBitrate: 128000, discordChannelBitrates: {}, toDiscordBitrate: 128000, toZellousBitrate: 128000, stereoToDiscord: true, stereoToZellous: true, frameMs: 20, ...bridge.hubView() });
  await sleep(1500);
  await policy({ v: 1, clear: true, ts: Date.now() });
  await sleep(10000);
  note("policy", { underKbps, limitsKbps: view.zellousRoom.acceptsFromZellousMaxKbps, afterKbps: await rate(sender, "audioOut", 8000) });
  await sender.evaluate("rig.voice.setCamera(true)");
  await sleep(8000);
  const state = bridge.hubView();
  note("limits", { hub: state.hub, videoRelays: state.forwarding?.videoRelays ?? 0, keyframeRequests: state.forwarding?.keyframeRequests ?? 0, discordVideo: view.discord.video });
  judge(result);
  console.log("AV_WITNESS_PASS isolated relay, headless browsers with a fake camera and microphone; nothing reached the live room");
} catch (error) {
  console.error("AV_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  await bridge?.close().catch(() => undefined);
  pool.destroy();
  await rig.close();
}
process.exit(process.exitCode ?? 0);
