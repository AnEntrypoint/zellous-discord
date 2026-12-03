import test from "node:test";
import assert from "node:assert/strict";
import type { Event, Filter } from "nostr-tools";
import { TextModeration } from "../../src/live/text-moderation.js";

const owner = "0".repeat(63) + "1";
const admin = "a".repeat(64);
const member = "d".repeat(64);
const other = "e".repeat(64);
const serverId = owner + ":s";
const nowS = Math.floor(Date.now() / 1000);
const event = (ns: string, author: string, target: string, body: Record<string, unknown> = {}) => ({ kind: 30078, pubkey: author, created_at: nowS, tags: [["d", "zellous-" + ns + ":" + serverId + ":" + target], ["s", serverId]], content: JSON.stringify(body) }) as unknown as Event;

function harness(options: { rolesKnown?: boolean; waitMs?: number; rolesWaitMs?: number; connected?: number; quorum?: number } = {}) {
  const asked: Array<{ filters: Filter[]; onEvent: (e: Event) => void; onEose: (url?: string) => void }> = [];
  const blocked: string[] = [];
  const roles = { known: options.rolesKnown ?? true };
  const gate = new TextModeration({
    serverId, subscribe: (_id, filters, onEvent, onEose) => { asked.push({ filters, onEvent, onEose }); }, unsubscribe: () => undefined, connected: () => options.connected ?? 2, quorum: options.quorum ?? 2, graceMs: 150,
    mayModerate: (author, target) => (author === owner || (roles.known && author === admin)) && target !== owner, admins: () => (roles.known ? [admin] : []), rolesKnown: () => roles.known,
    blocked: (_pubkey, route, reason) => blocked.push(route + ":" + reason), waitMs: options.waitMs ?? 2000, rolesWaitMs: options.rolesWaitMs ?? 2000
  });
  return { gate, asked, blocked, roles };
}
const tick = (ms: number = 20) => new Promise((done) => setTimeout(done, ms));

test("a first message waits until every connected relay has answered, so an older ban is applied", async () => {
  const { gate, asked, blocked } = harness();
  let verdict: unknown = "pending";
  const done = gate.barred(member, "message").then((value) => { verdict = value; });
  await tick(200);
  asked[0].onEose("one");
  await tick();
  assert.equal(verdict, "pending");
  asked[0].onEvent(event("ban", owner, member));
  asked[0].onEose("two");
  await done;
  assert.equal(verdict, "banned");
  assert.deepEqual(blocked, ["message:banned"]);
  assert.equal(gate.unanswered, 0);
});

test("the relays are asked only about ban, unban and timeout from the owner and admins", async () => {
  const { gate, asked } = harness();
  gate.watch(member);
  await tick(200);
  const [filter] = asked[0].filters;
  assert.deepEqual(filter.authors, [owner, admin].sort());
  assert.deepEqual(filter["#d"], ["ban", "timeout", "unban"].map((ns) => "zellous-" + ns + ":" + serverId + ":" + member));
});

test("an admin ban holds a message back until the roles are known", async () => {
  const { gate, asked, roles } = harness({ rolesKnown: false });
  let verdict: unknown = "pending";
  const done = gate.barred(member, "message").then((value) => { verdict = value; });
  await tick(200);
  asked[0].onEose("one");
  asked[0].onEose("two");
  roles.known = true;
  await tick(150);
  assert.equal(verdict, "pending", "an answer given under the owner-only question is not enough once admins are known");
  asked.at(-1)!.onEvent(event("ban", admin, member));
  asked.at(-1)!.onEose("one");
  asked.at(-1)!.onEose("two");
  await done;
  assert.equal(verdict, "banned");
});

test("silent relays delay a message only for the wait, and it is counted", async () => {
  const { gate } = harness({ waitMs: 120 });
  assert.equal(await gate.barred(other, "message"), null);
  assert.equal(gate.unanswered, 1);
});

test("a stream of new authors cannot keep pushing the answer away", async () => {
  const { gate, asked } = harness();
  const done = gate.barred(member, "message");
  await tick(200);
  for (let index = 0; index < 5; index += 1) { gate.watch(String(index).repeat(64)); await tick(180); }
  assert.equal(asked.length, 1);
  asked[0].onEvent(event("ban", owner, member));
  asked[0].onEose("one");
  asked[0].onEose("two");
  assert.equal(await done, "banned");
  assert.equal(asked.length, 2);
});

test("two silent relays out of five do not hold a message past the grace once three have answered, and fewer than three never counts", async () => {
  const slow = harness({ connected: 5, quorum: 3, waitMs: 1500 });
  const started = Date.now();
  const done = slow.gate.barred(member, "message");
  await tick(200);
  slow.asked[0].onEvent(event("ban", owner, member));
  for (const url of ["one", "two", "three"]) slow.asked[0].onEose(url);
  assert.equal(await done, "banned");
  assert.ok(Date.now() - started < 1200);
  assert.equal(slow.gate.unanswered, 0);
  const starved = harness({ connected: 1, quorum: 3, waitMs: 300 });
  const lone = starved.gate.barred(other, "message");
  await tick(200);
  starved.asked[0].onEose("one");
  await lone;
  assert.equal(starved.gate.unanswered, 1);
});

test("typing from an unchecked or barred person is not shown", async () => {
  const { gate, asked } = harness();
  assert.equal(gate.clear(member), false);
  await tick(200);
  asked[0].onEose("one");
  asked[0].onEose("two");
  assert.equal(gate.clear(member), true);
  asked[0].onEvent(event("timeout", admin, member, { expiry: nowS + 600 }));
  assert.equal(gate.clear(member), false);
});
