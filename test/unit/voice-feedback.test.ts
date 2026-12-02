import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chimePcm, FAILURE_NOTICE, RECOVERY_NOTICE, VoiceFeedback, type ChannelVoiceState } from "../../src/voice/feedback.js";
import { Welcome, WELCOME_HEADING, WELCOME_TEXT } from "../../src/live/welcome.js";
import { insideThread, quietPin } from "../../src/live/render.js";
import { customStatusHolders, customStatusText } from "../../src/mappers.js";
import { AudioSettings } from "../../src/voice/audio-settings.js";

const state = (extra: Partial<ChannelVoiceState> = {}): ChannelVoiceState => ({ channelId: "c", discordHumans: 1, zellousListeners: 0, joined: true, healthy: true, ...extra });

function rig(chime = false) {
  let clock = 1000000;
  const calls: string[] = [];
  const feedback = new VoiceFeedback({ setStatus: async (_c, status) => { calls.push("status:" + status); }, notify: async (_c, text) => { calls.push(text); }, chime: (kind) => { calls.push("chime:" + kind); } }, { status: true, notices: true, chime: () => chime, now: () => clock });
  const at = async (ms: number, states: ChannelVoiceState[]) => { clock += ms; await feedback.tick(states); return calls.splice(0); };
  return { at, feedback };
}

test("the voice channel status follows listeners at most every 15 s and is cleared when the bridge leaves", async () => {
  const { at } = rig();
  assert.deepEqual(await at(0, [state()]), ["status:Bridged to Zellous, 0 listeners"]);
  assert.deepEqual(await at(5000, [state({ zellousListeners: 1 })]), []);
  assert.deepEqual(await at(11000, [state({ zellousListeners: 1 })]), ["status:Bridged to Zellous, 1 listener"]);
  assert.deepEqual(await at(5000, []), ["status:"]);
});

test("a failure is announced after 15 s, once, and its recovery once", async () => {
  const { at } = rig();
  await at(0, [state()]);
  const down = [state({ healthy: false })];
  assert.deepEqual(await at(20000, down), []);
  assert.deepEqual(await at(14000, down), []);
  assert.deepEqual(await at(2000, down), [FAILURE_NOTICE]);
  assert.deepEqual(await at(60000, down), []);
  assert.deepEqual(await at(1000, [state()]), []);
  assert.deepEqual(await at(5000, [state()]), [RECOVERY_NOTICE]);
  assert.deepEqual(await at(60000, [state()]), []);
});

test("a short blip is never announced and nobody is told when only Zellous listeners are there", async () => {
  const { at } = rig();
  await at(0, [state()]);
  await at(1000, [state({ healthy: false })]);
  assert.deepEqual(await at(10000, [state()]), []);
  const empty = [state({ healthy: false, discordHumans: 0, zellousListeners: 1 })];
  await at(20000, empty);
  assert.ok(!(await at(60000, empty)).includes(FAILURE_NOTICE));
});

test("the join and leave chime is off by default and quiet when on", async () => {
  assert.equal(new AudioSettings(null).bool("joinChime"), false);
  const silent = rig(false);
  await silent.at(0, [state()]);
  assert.ok(!(await silent.at(5000, [state({ discordHumans: 2 })])).some((call) => call.startsWith("chime")));
  const loud = rig(true);
  assert.ok(!(await loud.at(0, [state()])).some((call) => call.startsWith("chime")));
  assert.ok((await loud.at(5000, [state({ discordHumans: 2 })])).includes("chime:join"));
  assert.ok((await loud.at(5000, [state()])).includes("chime:leave"));
  const pcm = chimePcm("join");
  let peak = 0;
  for (let index = 0; index < pcm.length; index += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(index)));
  assert.ok(peak > 1000 && peak <= 2600);
});

test("the welcome message is posted and pinned once per channel, and a failed pin retries without reposting", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zdb-welcome-"));
  try {
    const calls: string[] = [];
    let pinFails = true;
    const actions = { post: async (channelId: string) => { calls.push("post " + channelId); return "m-" + channelId; }, pin: async (channelId: string) => { calls.push("pin " + channelId); if (pinFails) throw new Error("pins full"); } };
    const path = join(dir, "welcome.json");
    assert.equal(await new Welcome(path, actions).ensure("1"), false);
    pinFails = false;
    assert.equal(await new Welcome(path, actions).ensure("1"), true);
    assert.equal(await new Welcome(path, actions).ensure("1"), false);
    assert.deepEqual(calls, ["post 1", "pin 1", "pin 1"]);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.ok(WELCOME_TEXT.length <= 2000 && WELCOME_TEXT.startsWith(WELCOME_HEADING) && WELCOME_TEXT.includes("/sb help") && WELCOME_TEXT.includes("Not carried"));
    const adopted = new Welcome(join(dir, "lost.json"), { ...actions, find: async () => "old" });
    assert.equal(await adopted.ensure("2"), false);
    assert.equal(adopted.posted, 0);
    assert.equal(calls.length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a pin the bridge bot makes on a message that never crossed stays on Discord", () => {
  assert.equal(quietPin("1", "1", false), true);
  assert.equal(quietPin("1", "1", true), false);
  assert.equal(quietPin("2", "1", false), false);
});

test("what is typed inside a thread is not bridged, channels are", () => {
  assert.equal(insideThread({ isThread: () => true }), true);
  assert.equal(insideThread({ isThread: () => false }), false);
  assert.equal(insideThread({ id: "1" }), false);
  assert.equal(insideThread(undefined), false);
});

test("a Discord custom status becomes the presence text", () => {
  assert.equal(customStatusText([{ type: 0, state: "x" }, { type: 4, state: "gone fishing", emoji: { name: "🎣" } }]), "🎣 gone fishing");
  assert.equal(customStatusText([{ type: 4, state: "x".repeat(90), emoji: { id: "1", name: "custom" } }]).length, 60);
  assert.equal(customStatusText([]), "");
  assert.equal(customStatusHolders([{ activities: [{ type: 4, state: "x" }] }, { activities: [{ type: 0, state: "y" }] }, {}]).length, 1);
});
