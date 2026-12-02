import assert from "node:assert/strict";
import test from "node:test";
import { HubForwarding, wantFor, type ForwardPeer, type ForwardVoice } from "../../src/voice/hub-forward.js";

function setup() {
  const messages: Array<[string, unknown]> = [];
  const plis: number[] = [];
  let complain = (): void => undefined;
  const track = { ssrc: 7 };
  const source: ForwardPeer = { videoOn: true, remoteVideoTrack: track, pc: { connectionState: "connected", getTransceivers: () => [{ receiver: { track, sendRtcpPLI: (ssrc: number) => { plis.push(ssrc); } } }] } };
  const sender = { onPictureLossIndication: { subscribe: (listener: () => void) => { complain = listener; } } };
  const viewer: ForwardPeer = { pc: { connectionState: "connected" }, relays: new Map([["a#v", { tx: { sender } }]]) };
  const voice: ForwardVoice = { sfu: { hub: "me" }, peers: new Map([["a", source], ["c", viewer]]), _dcSendJSON: (peer, message) => { messages.push([peer === source ? "a" : "c", message.q]); } };
  let now = 100000;
  const forwarding = new HubForwarding(() => voice, "me", () => now);
  return { messages, plis, voice, viewer, forwarding, complain: () => complain(), pass: (ms: number) => { now += ms; } };
}

test("a new video relay asks the sender for keyframes, then only when a viewer asks", () => {
  const { forwarding, plis, complain, pass } = setup();
  for (let second = 0; second < 12; second += 1) { forwarding.tick(); pass(1000); }
  assert.equal(plis.length, 6);
  complain();
  complain();
  assert.equal(plis.length, 7);
});

test("a sender is asked for a small picture only while every viewer wants one", () => {
  const { forwarding, messages, viewer, pass } = setup();
  forwarding.tick();
  assert.deepEqual(messages, []);
  viewer.videoWant = "low";
  forwarding.tick();
  forwarding.tick();
  viewer.videoWant = "auto";
  pass(100);
  forwarding.tick();
  assert.deepEqual(messages, [["a", "low"], ["a", "auto"]]);
  assert.equal(wantFor([]), "low");
  assert.equal(wantFor([{ videoWant: "low" }, {}]), "auto");
  assert.equal(wantFor([{ videoWant: "low" }, { videoWant: "high" }]), "high");
});

test("when another peer is the hub the bridge asks it for small video, since it shows none", () => {
  const { forwarding, messages, voice } = setup();
  voice.sfu = { hub: "a" };
  forwarding.tick();
  assert.deepEqual(messages, [["a", "low"]]);
});
