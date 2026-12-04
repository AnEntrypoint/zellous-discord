import { finalizeEvent, getEventHash, type Event } from "nostr-tools/pure";
import { policy } from "wireweave";

const SLICE = 256;
export const WORK_ATTEMPTS = 8_000_000;

export async function withWork(signed: Event, secretKey: Uint8Array, bits: number, attempts = WORK_ATTEMPTS): Promise<Event> {
  if (bits <= 0) return signed;
  const base = { kind: signed.kind, created_at: signed.created_at, content: signed.content, pubkey: signed.pubkey };
  const tags = signed.tags.filter((tag) => tag[0] !== "nonce");
  for (let nonce = 0; nonce < attempts; nonce += 1) {
    const candidate = { ...base, tags: [...tags, ["nonce", String(nonce), String(bits)]] };
    if (policy.workDone(getEventHash(candidate), bits)) return finalizeEvent({ kind: candidate.kind, created_at: candidate.created_at, content: candidate.content, tags: candidate.tags }, secretKey);
    if (nonce % SLICE === SLICE - 1) await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("the proof of work this server asks could not be finished");
}
