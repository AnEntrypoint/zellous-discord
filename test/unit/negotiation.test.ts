import assert from "node:assert/strict";
import test from "node:test";
import { acceptMungedOffers } from "../../src/voice/zellous.js";

test("an offer the voice client edited is applied as generated, and the edited copy stays for the other side", async () => {
  const applied: Array<{ type?: string; sdp?: string } | undefined> = [];
  let made = 0;
  const pc = acceptMungedOffers({
    createOffer: async () => { made += 1; return { type: "offer", sdp: "generated " + String(made) }; },
    createAnswer: async () => ({ type: "answer", sdp: "answer generated" }),
    setLocalDescription: async (description?: { type?: string; sdp?: string }) => { applied.push(description ? { ...description } : undefined); }
  });
  const offer = await pc.createOffer();
  offer.sdp += " edited";
  await pc.setLocalDescription!(offer);
  const answer = await pc.createAnswer();
  answer.sdp += " edited";
  await pc.setLocalDescription!(answer);
  await pc.setLocalDescription!({ type: "rollback" });
  assert.deepEqual(applied, [{ type: "offer", sdp: "generated 1" }, { type: "answer", sdp: "answer generated edited" }, { type: "rollback" }]);
  assert.equal(offer.sdp, "generated 1 edited");
});
