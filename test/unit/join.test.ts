import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zellousJoinLink } from "../../src/live/join.js";
import { Welcome, WELCOME_HEADING, welcomeText } from "../../src/live/welcome.js";
import { radioStatusText } from "../../src/radio/command.js";
import { sbHelp } from "../../src/soundboard/commands.js";

const link = zellousJoinLink("ab:discord-1");

test("Discord users are given the link that opens this server in Zellous", () => {
  assert.equal(link, "https://anentrypoint.github.io/zellous/nostr-chat/?room=ab%3Adiscord-1");
  for (const text of [welcomeText(link), sbHelp(link), radioStatusText({ config: null, configuredOn: 0, lastError: null } as never, link)]) assert.ok(text.includes("<" + link + ">"));
  assert.ok(welcomeText(link).startsWith(WELCOME_HEADING));
  assert.ok(welcomeText(link).length <= 2000);
});

test("an older pinned welcome is edited in place once and never posted again", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "zdb-welcome-edit-")), "welcome.json");
  writeFileSync(path, JSON.stringify({ c: { messageId: "m", pinned: true } }));
  const edits: string[] = [];
  let posts = 0;
  const actions = { post: async () => { posts += 1; return "new"; }, pin: async () => undefined, edit: async (_: string, id: string, text: string) => { edits.push(id + " " + text); } };
  const welcome = new Welcome(path, actions, () => undefined, "text two");
  assert.equal(await welcome.ensure("c"), true);
  assert.equal(await welcome.ensure("c"), false);
  assert.equal(await new Welcome(path, actions, () => undefined, "text two").ensure("c"), false);
  assert.deepEqual(edits, ["m text two"]);
  assert.equal(posts, 0);
});
