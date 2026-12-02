import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editTarget } from "../../src/live/source.js";
import { MessageLinks } from "../../src/live/links.js";

const id = (digit: string) => digit.repeat(64);

test("an edit tag names the original event and an impossible original time is ignored", () => {
  assert.deepEqual(editTarget([["edit", id("a"), "100"]], 200), { rootId: id("a"), originalAt: 100 });
  assert.equal(editTarget([["edit", id("a"), "300"]], 200), null);
  assert.equal(editTarget([["edit", "short", "100"]], 200), null);
  assert.equal(editTarget([["e", id("a")]], 200), null);
});

test("a link is found by the original event after any number of edits and survives a reload", () => {
  const dir = mkdtempSync(join(tmpdir(), "zdb-edit-"));
  try {
    const path = join(dir, "message-links.json");
    const links = new MessageLinks(path);
    const link = { zellousId: id("a"), discordIds: ["1000000000000000001"], channelId: "805320534370943016", origin: "zellous" as const, authorPubkey: id("f"), discordUserId: null, name: "Ann", text: "one", createdAt: 1 };
    links.add(link);
    links.replace(id("a"), { ...link, zellousId: id("b"), rootId: id("a") });
    links.replace(id("b"), { ...link, zellousId: id("c"), rootId: id("a") });
    const reloaded = new MessageLinks(path);
    assert.equal(reloaded.byRoot(id("a"))?.zellousId, id("c"));
    assert.equal(reloaded.byZellous(id("b")), null);
    assert.equal(reloaded.byDiscord("1000000000000000001")?.zellousId, id("c"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

