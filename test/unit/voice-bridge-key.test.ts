import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config.js";
import { publicKeyHex } from "../../src/identity.js";
import { voiceBridgeKey } from "../../src/voice/zellous.js";

const base = { DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "" };

test("the bridge voice key sorts above peers so the bridge is the offerer, and it is cached at mode 600", () => {
  const dir = mkdtempSync(join(tmpdir(), "vbk-"));
  const config = loadConfig({ ...base, BRIDGE_STATE_DIR: dir, VOICE_BRIDGE_OFFERER_PREFIX: "ff" });
  const key = voiceBridgeKey(config);
  const pubkey = publicKeyHex(key);
  assert.ok(pubkey.startsWith("ff"), pubkey.slice(0, 8));
  assert.equal(statSync(join(dir, "voice-bridge-key.json")).mode & 0o777, 0o600);
  assert.equal(publicKeyHex(voiceBridgeKey(loadConfig({ ...base, BRIDGE_STATE_DIR: dir, VOICE_BRIDGE_OFFERER_PREFIX: "ff" }))), pubkey);
  assert.ok(pubkey > "feffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "not above ordinary peers");
});

test("an empty prefix keeps the plain derived key", () => {
  const dir = mkdtempSync(join(tmpdir(), "vbk-"));
  const plain = publicKeyHex(voiceBridgeKey(loadConfig({ ...base, BRIDGE_STATE_DIR: dir, VOICE_BRIDGE_OFFERER_PREFIX: "" })));
  const vanity = publicKeyHex(voiceBridgeKey(loadConfig({ ...base, BRIDGE_STATE_DIR: dir, VOICE_BRIDGE_OFFERER_PREFIX: "f" })));
  assert.notEqual(plain, vanity);
  assert.ok(vanity.startsWith("f"));
});
