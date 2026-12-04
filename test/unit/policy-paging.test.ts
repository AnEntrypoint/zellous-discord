import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event, Filter } from "nostr-tools";
import { StaffDeletions } from "../../src/live/staff-deletions.js";

const CAP = 100;
const owner = generateSecretKey();
const server = getPublicKey(owner) + ":paged";
const now = Math.floor(Date.now() / 1000);

const bans = Array.from({ length: 230 }, (_, index) => {
  const target = getPublicKey(generateSecretKey());
  return { target, event: finalizeEvent({ kind: 30078, created_at: now - 1000 + index, tags: [["d", "zellous-ban:" + server + ":" + target], ["s", server]], content: "{}" }, owner) };
});

function matches(filter: Filter & { until?: number }, event: Event): boolean {
  if (filter.kinds && !filter.kinds.includes(event.kind)) return false;
  if (filter.authors && !filter.authors.includes(event.pubkey)) return false;
  if (filter.until !== undefined && event.created_at > filter.until) return false;
  return Object.entries(filter).every(([name, wanted]) => name[0] !== "#" || event.tags.some((tag) => tag[0] === name.slice(1) && (wanted as string[]).includes(tag[1])));
}

test("policy records past a relay's answer cap are read page by page through the bridge's policy pool", async () => {
  const pool = {
    subscribe: (_id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void) => {
      setImmediate(() => {
        for (const filter of filters) for (const item of bans.filter((ban) => matches(filter, ban.event)).sort((a, b) => b.event.created_at - a.event.created_at).slice(0, CAP)) onEvent(item.event);
        onEose?.("wss://one");
      });
    },
    unsubscribe: () => undefined
  };
  const staff = new StaffDeletions({ serverId: server, relays: 1, pool });
  staff.start();
  const oldest = bans[0].target;
  const deadline = Date.now() + 5000;
  while (!staff.policyStore().state(server).banned.has(oldest) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(staff.policyStore().state(server).banned.size, bans.length);
  assert.equal(staff.pagedReadsFailed, 0);
  staff.close();
});
