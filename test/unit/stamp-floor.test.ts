import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { continueStamps, type StampedTemplate } from "../../src/voice/stamp-floor.js";

const NOW = 1000000;

function signer(path: string) {
  const auth = { sign: (template: StampedTemplate): unknown => template.created_at };
  continueStamps(auth, path, () => NOW);
  return (d: string, at = NOW, kind = 30078) => auth.sign({ kind, created_at: at, tags: [["d", d]] }) as number;
}

test("voice events signed after a restart are dated after everything signed before it", () => {
  const dir = mkdtempSync(join(tmpdir(), "zdb-stamp-"));
  const path = join(dir, "voice-stamp");
  const before = signer(path);
  assert.equal(before("zellous-voice:room", NOW + 35), NOW + 35);
  assert.equal(before("zellous-rtc:room:a:b:offer:sdp", NOW + 36), NOW + 36);
  const after = signer(path);
  assert.equal(after("zellous-voice:room"), NOW + 37);
  assert.equal(after("zellous-rtc:room:a:b:offer:sdp"), NOW + 38);
  assert.equal(after("zellous-roles:server"), NOW);
  assert.equal(after("zellous-voice:room", NOW, 42), NOW);
  assert.equal(after("zellous-voice:room", NOW + 90), NOW + 90);
  writeFileSync(path, String(NOW + 100000));
  assert.equal(signer(path)("zellous-voice:room"), NOW);
  rmSync(dir, { recursive: true, force: true });
});
