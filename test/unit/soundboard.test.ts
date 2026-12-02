import test from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { SoundboardBoard } from "../../src/soundboard/board.js";
import { registerSbCommands } from "../../src/soundboard/register.js";
import { RolesView } from "../../src/radio/schema.js";
import { fetchBlob } from "../../src/soundboard/media.js";
import { SB_COMMAND } from "../../src/soundboard/commands.js";

const ownerKey = generateSecretKey();
const owner = getPublicKey(ownerKey);
const serverId = owner + ":s";
const aKey = generateSecretKey();
const bKey = generateSecretKey();
const a = getPublicKey(aKey);
const b = getPublicKey(bKey);
const now = Math.floor(Date.now() / 1000);
const clip = (id: string, name: string) => ({ id, name, url: "https://blob.example/" + id, sha256: "c".repeat(64), bytes: 10, durMs: 500, order: 0, allow: "all" });

function board(): { board: SoundboardBoard; send: (key: Uint8Array, clips: object[], at?: number) => boolean } {
  const roles = new RolesView(serverId);
  const instance = new SoundboardBoard({ subscribe: () => null }, serverId, roles);
  return { board: instance, send: (key, clips, at = now) => instance.observe(finalizeEvent({ kind: 30078, created_at: at, tags: [["d", "zellous-soundboard:" + serverId]], content: JSON.stringify({ v: 1, clips }) }, key)) };
}

test("board merges members, replaces older events and resolves names, ids and author prefixes", () => {
  const { board: instance, send } = board();
  assert.equal(send(aKey, [clip("boom", "Boom"), clip("same", "Same")]), true);
  assert.equal(send(bKey, [clip("same", "Same")]), true);
  assert.equal(send(aKey, [clip("old", "Old")], now - 5), false);
  assert.equal(instance.clips().length, 3);
  assert.equal(instance.find("boom").clip?.author, a);
  assert.equal(instance.find("BOOM").clip?.id, "boom");
  assert.equal(instance.find("same").clip, null);
  assert.equal(instance.find("same").ambiguous.length, 2);
  assert.equal(instance.find(b.slice(0, 8) + ":same").clip?.author, b);
  assert.equal(send(aKey, [clip("boom", "Boom")], now + 1), true);
  assert.equal(instance.clips().length, 2);
});

test("registration posts the sb command once and reports a failure without ids", async () => {
  const calls: string[] = [];
  const ok = await registerSbCommands("t", "367741339393327104", (async (_token: string, method: string, path: string, body?: unknown) => {
    calls.push(method + " " + path);
    if (method === "GET") return { id: "123456789012345678" };
    assert.ok(["sb", "radio"].includes((body as { name: string }).name));
    return {};
  }) as never);
  assert.equal(ok.registered, true);
  assert.deepEqual(calls, ["GET /oauth2/applications/@me", "POST /applications/123456789012345678/guilds/367741339393327104/commands", "POST /applications/123456789012345678/guilds/367741339393327104/commands"]);
  const failed = await registerSbCommands("t", "367741339393327104", (async () => { throw new Error("Discord REST failed with status 403 for 123456789012345678"); }) as never);
  assert.equal(failed.registered, false);
  assert.ok(!/[0-9]{17}/.test(String(failed.error)));
  assert.deepEqual(SB_COMMAND.options.map((option) => option.name), ["list", "play", "stop", "help"]);
});

test("blob fetch enforces size, hash, redirects and private hosts", async () => {
  const body = Buffer.from("hello");
  const sha = (await import("node:crypto")).createHash("sha256").update(body).digest("hex");
  const fetcher = (async (url: string) => {
    if (url.endsWith("/redirect")) return new Response(null, { status: 302, headers: { location: "/final" } });
    if (url.endsWith("/big")) return new Response(Buffer.alloc(1048577), { status: 200 });
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  const resolver = async () => ["93.184.216.34"];
  assert.deepEqual(await fetchBlob("https://blob.example/final", sha, { allowPrivate: false, timeoutMs: 1000, resolver, fetcher }), body);
  assert.deepEqual(await fetchBlob("https://blob.example/redirect", sha, { allowPrivate: false, timeoutMs: 1000, resolver, fetcher }), body);
  await assert.rejects(fetchBlob("https://blob.example/final", "0".repeat(64), { allowPrivate: false, timeoutMs: 1000, resolver, fetcher }), /CLIP_SHA_MISMATCH/);
  await assert.rejects(fetchBlob("https://blob.example/big", sha, { allowPrivate: false, timeoutMs: 1000, resolver, fetcher }), /CLIP_TOO_LARGE/);
  await assert.rejects(fetchBlob("https://blob.example/final", sha, { allowPrivate: false, timeoutMs: 1000, resolver: async () => ["10.0.0.1"], fetcher }), /PRIVATE_ADDRESS/);
});

test("mute lists count only from moderators and above and never against an equal or higher rank", () => {
  const roles = new RolesView(serverId);
  const modKey = generateSecretKey();
  const mod = getPublicKey(modKey);
  roles.apply(finalizeEvent({ kind: 30078, created_at: now - 5, tags: [["d", "zellous-roles:" + serverId]], content: JSON.stringify({ admins: [a], mods: [mod] }) }, ownerKey));
  const instance = new SoundboardBoard({ subscribe: () => null }, serverId, roles);
  const mute = (key: Uint8Array, muted: string[], at = now) => instance.observe(finalizeEvent({ kind: 30078, created_at: at, tags: [["d", "zellous-soundboard-mute:" + serverId]], content: JSON.stringify({ v: 1, muted }) }, key));
  assert.equal(mute(bKey, [owner]), true);
  assert.equal(instance.isMuted(owner), false);
  mute(modKey, [b, a, owner, mod]);
  assert.deepEqual([...instance.muted()].sort(), [b].sort());
  mute(aKey, [mod, owner], now + 1);
  assert.equal(instance.isMuted(mod), true);
  assert.equal(instance.isMuted(owner), false);
  assert.equal(roles.rank(owner), 4);
  assert.equal(roles.rank(a), 3);
  assert.equal(roles.rank(mod), 2);
  assert.equal(roles.rank(b), 0);
});
