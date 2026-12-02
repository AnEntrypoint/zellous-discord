import assert from "node:assert/strict";

export function missingRemovals(events, removals) {
  return events.filter((event) => !removals.some((removal) => removal.kind === 5 && removal.pubkey === event.pubkey && removal.tags.some((tag) => tag[0] === "e" && tag[1] === event.id))).map((event) => event.id);
}

export async function cleanAll(steps) {
  const failures = [];
  for (const [label, step] of steps) {
    try { await step(); } catch (error) { failures.push(label + ": " + error.message); }
  }
  assert.equal(failures.length, 0, "WITNESS_CLEANUP_FAILED " + failures.join("; "));
}

export function selfTestCleanup() {
  const posted = [{ id: "a", pubkey: "p" }, { id: "b", pubkey: "q" }];
  const removal = (pubkey, id) => ({ kind: 5, pubkey, tags: [["e", id]] });
  assert.deepEqual(missingRemovals(posted, [removal("p", "a"), removal("q", "b")]), []);
  assert.deepEqual(missingRemovals(posted, [removal("p", "a"), removal("p", "b")]), ["b"]);
  return 2;
}
