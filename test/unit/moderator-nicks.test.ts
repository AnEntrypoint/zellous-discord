import assert from "node:assert/strict";
import test from "node:test";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import type { Event, Filter } from "nostr-tools";
import { Bans } from "wireweave/bans";
import { ModeratorNicks } from "../../src/live/moderator-nicks.js";
import { friendlyGuestName, ZellousNames, type NamePool } from "../../src/live/names.js";

const keys = { owner: generateSecretKey(), admin: generateSecretKey(), mod: generateSecretKey(), stranger: generateSecretKey(), member: generateSecretKey() };
const pub = Object.fromEntries(Object.entries(keys).map(([name, key]) => [name, getPublicKey(key)])) as Record<keyof typeof keys, string>;
const serverId = pub.owner + ":nicks";
const client = new Bans({ relayPool: { subscribe: () => undefined, unsubscribe: () => undefined }, auth: {} } as never) as unknown as { policy: { ingest(server: string, event: unknown): boolean }; _mayModerate(server: string, author: string, target: string, action: string): boolean };
client.policy.ingest(serverId, finalizeEvent({ kind: 30078, created_at: 1, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [pub.admin], mods: [pub.mod] }) }, keys.owner));

function nickEvent(author: keyof typeof keys, target: string, nick: string, at: number): Event {
  return finalizeEvent({ kind: 30078, created_at: at, tags: [["d", "zellous-modnick:" + serverId + ":" + target], ["s", serverId]], content: JSON.stringify({ action: "modnick", pubkey: target, nick }) }, keys[author]);
}

function pool(events: Event[]): NamePool {
  return { subscribe: (_id: string, filters: Filter[], onEvent: (event: Event) => void, onEose?: (url?: string) => void) => { setImmediate(() => { for (const event of events) if (filters.some((f) => (f.kinds ?? []).includes(event.kind) && (!f.authors || f.authors.includes(event.pubkey)))) onEvent(event); onEose?.("one"); }); }, unsubscribe: () => undefined };
}

function nicks(events: Event[]) {
  const source = pool(events);
  return new ModeratorNicks({ serverId, subscribe: (id, f, e, o) => source.subscribe(id, f, e, o), unsubscribe: () => undefined, connected: () => 1, quorum: 1, mayModerate: (author, target, action) => client._mayModerate(serverId, author, target, action), staff: () => [pub.admin, pub.mod], rolesKnown: () => true });
}

test("a nickname set by a moderator is the name shown, even for someone with no profile", async () => {
  const set = nicks([nickEvent("mod", pub.member, "Quiet Corner", 100)]);
  const names = new ZellousNames(pool([]), serverId, { overrides: set, retryDelayMs: 5, waitMs: 50 });
  assert.equal(await names.resolve(pub.member), "Quiet Corner");
  names.close();
});

test("only the client's rule counts: not a stranger, not a moderator naming an admin or the owner", async () => {
  const set = nicks([nickEvent("stranger", pub.member, "no", 100), nickEvent("mod", pub.admin, "no", 100), nickEvent("mod", pub.owner, "no", 100)]);
  const names = new ZellousNames(pool([]), serverId, { overrides: set, retryDelayMs: 5, waitMs: 50 });
  for (const who of [pub.member, pub.admin]) assert.equal(await names.resolve(who), friendlyGuestName(who));
  names.close();
});

test("the later of the member's own server nickname and the moderator's wins, and clearing returns the profile name", async () => {
  const profile = finalizeEvent({ kind: 0, created_at: 10, tags: [], content: JSON.stringify({ name: "Profile" }) }, keys.member);
  const own = finalizeEvent({ kind: 30078, created_at: 200, tags: [["d", "zellous-nick:" + serverId]], content: JSON.stringify({ nick: "Own" }) }, keys.member);
  for (const [events, expected] of [[[nickEvent("admin", pub.member, "Set", 300)], "Set"], [[nickEvent("admin", pub.member, "Set", 100)], "Own"], [[nickEvent("admin", pub.member, "", 300)], "Profile"], [[nickEvent("mod", pub.member, "Older", 250), nickEvent("admin", pub.member, "Newer", 260)], "Newer"]] as const) {
    const names = new ZellousNames(pool([profile, own]), serverId, { overrides: nicks([...events]), retryDelayMs: 5, waitMs: 50 });
    assert.equal(await names.resolve(pub.member), expected);
    names.close();
  }
});

test("a staff list that flaps does not send the nickname subscription again; a new signer does", () => {
  const sent: string[] = [];
  let staff = [pub.admin, pub.mod];
  const set = new ModeratorNicks({ serverId, subscribe: (_id, filters) => { sent.push(String(filters[0].authors?.length)); }, unsubscribe: () => undefined, connected: () => 1, quorum: 1, mayModerate: () => true, staff: () => staff, rolesKnown: () => true });
  for (const next of [[pub.admin, pub.mod], [], [pub.mod], [pub.admin, pub.mod], [pub.admin, pub.mod, pub.member]]) { staff = next; set.refresh(); }
  assert.deepEqual(sent, ["3", "4"]);
});
