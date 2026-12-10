import assert from "node:assert/strict";
import test from "node:test";
import { careForIce, embedCandidates, IceCare, predictPorts, PREDICTED_PORTS, summarize, type Attempt, type CaredPeer, type CaredVoice } from "../../src/voice/ice-care.js";

const description = (fragment: string) => ({ type: "answer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:" + fragment + "\r\n" });

test("candidates from trickle and from the description are both tallied", async () => {
  const pc = careForIce({ addIceCandidate: async () => undefined, setRemoteDescription: async () => undefined, zdbIce: undefined as { received: string[] } | undefined }, () => 1);
  await (pc.addIceCandidate as (value: unknown) => Promise<unknown>)({ candidate: "candidate:1 1 udp 1 a 1 typ host" });
  await (pc.setRemoteDescription as (value: unknown) => Promise<unknown>)({ sdp: "a=candidate:2 1 udp 1 b 2 typ srflx\r\n" });
  assert.equal(summarize(pc.zdbIce?.received ?? []).srflx, 1);
  assert.equal(summarize(pc.zdbIce?.received ?? []).host, 1);
});

test("gathered candidates travel inside the description of the same negotiation only", () => {
  const offer = description("aaaa").sdp;
  const gathered = offer + "a=candidate:1 1 udp 1 10.0.0.1 5000 typ host\r\n";
  assert.match(embedCandidates(offer, gathered), /typ host\r\n$/);
  assert.equal(embedCandidates(description("cccc").sdp, gathered).includes("typ host"), false);
});

test("the candidate summary counts kinds and the distinct public ports a peer shows", () => {
  const summary = summarize(["candidate:1 1 udp 1 x.local 1 typ host", "candidate:2 1 udp 1 192.0.2.1 1000 typ srflx", "candidate:3 1 udp 1 192.0.2.1 2000 typ srflx", "candidate:4 1 tcp 1 192.0.2.2 9 typ host"]);
  assert.deepEqual([summary.host, summary.mdns, summary.srflx, summary.srflxPorts, summary.tcp], [2, 1, 2, 2, 1]);
});

test("redials back off even when the closer redials at once, and the library's signal extras are kept", () => {
  let now = 100000;
  const dialled: string[] = [];
  const reports: Attempt[] = [];
  const published: unknown[][] = [];
  const peers = new Map<string, CaredPeer>();
  const voice: CaredVoice = {
    peers,
    _closePeer: (key) => { peers.delete(key); },
    _maybeConnect: (key) => { dialled.push(key); peers.set(key, { pc: { connectionState: "connecting", zdbIce: { createdAt: now, received: [], predicted: new Set<string>() } } }); },
    _publishSignal: (...parts) => { published.push(parts); }
  };
  const care = new IceCare(() => voice, (attempt) => reports.push(attempt), () => now);
  care.install(voice);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    voice._maybeConnect?.("peer");
    care.tick();
    now += 17000;
    voice._closePeer?.("peer");
  }
  assert.equal(dialled.length, 3);
  assert.deepEqual([care.health().failed.attempts, care.health().neverConnected, care.health().connected.attempts, care.health().recent.length], [3, 3, 0, 3]);
  assert.equal(reports.filter((item) => item.outcome === "ended-never-connected").length, 3);
  voice._maybeConnect?.("peer", true);
  assert.equal(dialled.length, 4);
  voice._publishSignal?.("peer", "answer", { type: "answer", sdp: "v=0\r\n" }, { re: "abcd" });
  assert.deepEqual(published[0][3], { re: "abcd" });
});

const srflx = (port: number, address = "192.0.2.1") => "candidate:" + String(port) + " 1 udp 1 " + address + " " + String(port) + " typ srflx";

test("the next public ports are predicted only for a peer whose ports rise in small steps", () => {
  assert.equal(predictPorts([srflx(4000), srflx(4000)]).pattern, "one");
  assert.equal(predictPorts([srflx(4000), srflx(52000)]).pattern, "random");
  const guess = predictPorts([srflx(4002), srflx(4000), srflx(4006)]);
  assert.deepEqual([guess.pattern, guess.address, guess.ports[0], guess.ports[1], guess.ports.length], ["sequential", "192.0.2.1", 4008, 4010, PREDICTED_PORTS]);
});

test("predicted ports are tried once, after the description, and never past the bound", async () => {
  const added: string[] = [];
  const pc = careForIce({ addIceCandidate: async (candidate?: { candidate?: string }) => { added.push(String(candidate?.candidate)); }, setRemoteDescription: async (_description?: unknown) => undefined });
  const add = pc.addIceCandidate as (value: unknown) => Promise<unknown>;
  await add({ candidate: srflx(4000) });
  await add({ candidate: srflx(4001) });
  assert.equal(added.length, 2);
  await (pc.setRemoteDescription as (value: unknown) => Promise<unknown>)({ sdp: "v=0" });
  assert.equal(added.length, 2 + PREDICTED_PORTS);
  await add({ candidate: srflx(4002) });
  assert.equal(added.length, 3 + PREDICTED_PORTS);
});
