import assert from "node:assert/strict";
import test from "node:test";
import { CandidateHold, careForIce, CONNECT_PATIENCE_MS, embedCandidates, IceCare, summarize, type Attempt, type CaredPeer, type CaredVoice } from "../../src/voice/ice-care.js";

const description = (fragment: string) => ({ type: "answer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=ice-ufrag:" + fragment + "\r\n" });

function connection() {
  const added: string[] = [];
  const pc = {
    connectionState: "connecting",
    remoteDescription: null as { sdp: string } | null,
    addIceCandidate: async (candidate?: { candidate?: string; usernameFragment?: string | null }) => {
      if (candidate?.usernameFragment && !pc.remoteDescription?.sdp.includes(candidate.usernameFragment)) throw new Error("No media section matched the ICE usernameFragment");
      added.push(String(candidate?.candidate));
    },
    setRemoteDescription: async (value: { sdp?: string }) => { pc.remoteDescription = { sdp: String(value.sdp) }; }
  };
  return { pc, added };
}

test("a candidate of another negotiation is held and given to the connection that gets its description", async () => {
  const hold = new CandidateHold();
  const old = connection();
  careForIce(old.pc, hold);
  await old.pc.setRemoteDescription(description("aaaa"));
  await old.pc.addIceCandidate({ candidate: "new-one", usernameFragment: "bbbb" });
  await old.pc.addIceCandidate({ candidate: "current", usernameFragment: "aaaa" });
  assert.deepEqual(old.added, ["current"]);
  const next = connection();
  careForIce(next.pc, hold);
  await next.pc.setRemoteDescription(description("bbbb"));
  assert.deepEqual(next.added, ["new-one"]);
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

test("restarts wait for slow checks, redials back off and each attempt is reported once", () => {
  let now = 100000;
  const restarted: string[] = [];
  const dialled: string[] = [];
  const reports: Attempt[] = [];
  const peers = new Map<string, CaredPeer>();
  const voice: CaredVoice = {
    peers,
    _doIceRestart: (_peer, key) => { restarted.push(key); },
    _maybeConnect: (key) => { dialled.push(key); peers.set(key, { pc: { connectionState: "connecting", zdbIce: { createdAt: now, received: [], held: 0, released: 0 } } }); }
  };
  const care = new IceCare(() => voice, (attempt) => reports.push(attempt), () => now);
  care.install(voice);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    voice._maybeConnect?.("peer");
    care.tick();
    const peer = peers.get("peer") as CaredPeer;
    now += 8000;
    voice._doIceRestart?.(peer, "peer", null);
    if (peer.connectTimer) clearTimeout(peer.connectTimer);
    now += CONNECT_PATIENCE_MS;
    voice._doIceRestart?.(peer, "peer", null);
    peers.delete("peer");
    care.tick();
  }
  assert.equal(restarted.length, 3);
  assert.equal(care.restartsDeferred, 3);
  assert.equal(reports.filter((item) => item.outcome === "ended-never-connected").length, 3);
  voice._maybeConnect?.("peer");
  assert.equal(dialled.length, 3);
  voice._maybeConnect?.("peer", true);
  assert.equal(dialled.length, 4);
});
