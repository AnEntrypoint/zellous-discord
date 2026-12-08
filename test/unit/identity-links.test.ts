import assert from "node:assert/strict";
import test from "node:test";
import { nip19 } from "nostr-tools";
import { IdentityLinks, PENDING_MS, unlinkWord } from "../../src/live/identity-links.js";
import { handleLink, type LinkInteraction } from "../../src/live/link-command.js";
import { tempDir } from "../tmp.js";

const key = "a".repeat(64);
const mine = "111111111111111111";
const other = "222222222222222222";
const profile = (content: string, at = 1) => ({ pubkey: key, created_at: at, content });

test("a link needs the code from Discord in the profile of that key, and is stored", () => {
  let now = 1000;
  const dir = tempDir("zdb-link-");
  const links = new IdentityLinks(dir, () => now);
  const asked = links.ask(mine, key);
  assert.ok(asked.ok);
  assert.deepEqual(links.watched(), [key]);
  links.read([profile(JSON.stringify({ about: "hello" }))]);
  assert.equal(links.accounts.size, 0);
  links.read([profile(JSON.stringify({ about: asked.code }), 2)]);
  assert.deepEqual(new IdentityLinks(dir).accounts.get(key), [mine]);
  assert.deepEqual(links.ask(mine, key), { ok: false, reason: "linked" });
  const late = links.ask(other, key);
  assert.ok(late.ok);
  now += PENDING_MS + 1;
  links.read([profile(JSON.stringify({ about: late.code }), 3)]);
  assert.deepEqual(links.accounts.get(key), [mine]);
});

test("either side can revoke, but not while the Discord account is barred", () => {
  const links = new IdentityLinks(tempDir("zdb-link-"));
  const asked = links.ask(mine, key);
  assert.ok(asked.ok);
  links.read([profile(asked.code)]);
  links.barred = () => "banned";
  links.read([profile(unlinkWord(mine), 2)]);
  assert.deepEqual(links.revoke(mine), { removed: 0, kept: 1 });
  links.barred = () => null;
  links.read([profile(unlinkWord(mine), 3)]);
  assert.equal(links.accounts.size, 0);
  assert.equal(links.mentions.size, 0);
});

test("the command answers privately and refuses what is not a public key", async () => {
  const links = new IdentityLinks(tempDir("zdb-link-"));
  const said: string[] = [];
  const run = (commandName: string, value: string | null) => handleLink(links, "g", { commandName, guildId: "g", user: { id: mine }, options: { getString: () => value }, isChatInputCommand: () => true, reply: async (options: { content: string; flags?: number }) => { assert.equal(options.flags, 64); said.push(options.content); } } as LinkInteraction);
  await run("link", "not a key");
  await run("link", nip19.npubEncode(key));
  await run("link", null);
  await run("unlink", null);
  assert.match(said[0], /not a Zellous public key/);
  assert.match(said[1], new RegExp("discord-link:" + mine));
  assert.match(said[2], /No linked account/);
  assert.match(said[3], /Removed 0/);
});
