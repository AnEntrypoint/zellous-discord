import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Event } from "nostr-tools";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { MessageLinks } from "../../src/live/links.js";
import { ZellousWriter } from "../../src/live/zellous-writer.js";
import { BridgeEchoStore } from "../../src/sync/echo.js";
import type { Config } from "../../src/config.js";
import type { WirePool } from "../../src/wireweave-types.js";
import { tempDir } from "../tmp.js";

const DISCORD = "1000000000000000001";
const ZELLOUS = "a".repeat(64);

function rig(config: Partial<Config>) {
  const dir = tempDir("zdb-origin-removal-");
  const published: Event[] = [];
  const pool = { publish: (event: Event) => { published.push(event); }, addEventListener: () => undefined, removeEventListener: () => undefined, subscribe: () => null } as unknown as WirePool;
  const links = new MessageLinks(join(dir, "message-links.json"));
  links.add({ zellousId: ZELLOUS, discordIds: [DISCORD], channelId: "805320534370943016", origin: "zellous", authorPubkey: "f".repeat(64), discordUserId: null, name: "Ann", text: "one", createdAt: 1 });
  const writer = new ZellousWriter({ bridgeStateDir: dir, ...config } as Config, "server", pool, new BridgeEchoStore(dir), links, { info: () => undefined, warn: () => undefined } as never);
  return { dir, published, writer, deletions: () => published.filter((event) => event.kind === 5) };
}

test("a Zellous message removed for a Discord moderator is deleted with the Bridge role key while the role signs", () => {
  const role = generateSecretKey();
  const { dir, writer, deletions } = rig({});
  try {
    writer.roleSigner = () => role;
    writer.discordDeleted(DISCORD);
    const found = deletions();
    assert.equal(found.length, 1);
    assert.equal(found[0].pubkey, getPublicKey(role));
    assert.deepEqual(found[0].tags.filter((tag) => tag[0] === "e").map((tag) => tag[1]), [ZELLOUS]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("without the Bridge role the bridge key still deletes it when that key is the owner key", () => {
  const owner = generateSecretKey();
  const hex = Buffer.from(owner).toString("hex");
  const { dir, writer, deletions } = rig({ zellousServerOwnerHex: getPublicKey(owner), bridgePrivateKeyHex: { reveal: () => hex } as never });
  try {
    writer.discordDeleted(DISCORD);
    const found = deletions();
    assert.equal(found.length, 1);
    assert.equal(found[0].pubkey, getPublicKey(owner));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("without the Bridge role and with a bridge key that is not the owner nothing is deleted", () => {
  const { dir, writer, deletions } = rig({ zellousServerOwnerHex: getPublicKey(generateSecretKey()) });
  try {
    writer.discordDeleted(DISCORD);
    assert.equal(deletions().length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
