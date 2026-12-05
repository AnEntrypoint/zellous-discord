import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event, Filter } from "nostr-tools";
import { StaffDeletions } from "../../src/live/staff-deletions.js";
import { policyRelays, type DedicatedNamePool } from "../../src/live/name-sources.js";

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

const old = (() => {
  const target = getPublicKey(generateSecretKey());
  return { target, event: finalizeEvent({ kind: 30078, created_at: now - 50000, tags: [["d", "zellous-ban:" + server + ":" + target], ["s", server]], content: "{}" }, owner) };
})();

function unevenRelays(honourOnly: boolean) {
  const holdings = new Map([["wss://newest", bans], ["wss://oldest", [old]]]);
  const urls = [...holdings.keys()];
  const alone: string[] = [];
  const fake = {
    urls,
    relays: new Map(urls.map((url) => [url, { ws: { readyState: 1 } }])),
    connect: () => undefined,
    disconnect: () => undefined,
    unsubscribe: () => undefined,
    subscribe: (_id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string, asked?: number) => void, options?: { only?: string }) => {
      const asked = honourOnly && options?.only ? [options.only] : urls;
      if (options?.only) alone.push(options.only);
      setImmediate(() => {
        for (const url of asked) {
          for (const filter of filters) for (const item of holdings.get(url)!.filter((ban) => matches(filter, ban.event)).sort((a, b) => b.event.created_at - a.event.created_at).slice(0, CAP)) onEvent(item.event);
          onEose?.(url, asked.length);
        }
      });
    }
  };
  return { fake: fake as unknown as DedicatedNamePool, alone };
}

async function bannedAfterPaging(honourOnly: boolean) {
  const { fake, alone } = unevenRelays(honourOnly);
  const staff = new StaffDeletions({ serverId: server, relays: 2, pool: policyRelays(fake) });
  staff.start();
  const wanted = bans.length + 1;
  const deadline = Date.now() + 3000;
  while (staff.policyStore().state(server).banned.size < wanted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  const banned = staff.policyStore().state(server).banned;
  const result = { size: banned.size, oldest: banned.has(old.target), middle: banned.has(bans[0].target), alone: new Set(alone).size };
  staff.close();
  return result;
}

test("each relay is paged by itself, so one relay's old record does not end another relay's list early", async () => {
  assert.deepEqual(await bannedAfterPaging(true), { size: bans.length + 1, oldest: true, middle: true, alone: 2 });
});

test("red check: a wrapper that asks every relay for each page loses the records between the two relays' pages", async () => {
  const lost = await bannedAfterPaging(false);
  assert.equal(lost.oldest, true);
  assert.equal(lost.middle, false);
  assert.ok(lost.size < bans.length + 1);
});
