import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { leftoverMessage, runInTmp } from "./lib/run-tmp.mjs";

function selfTest() {
  const mine = () => readdirSync(tmpdir()).filter((name) => name.startsWith("zdb-run-"));
  const before = new Set(mine());
  const make = "const fs = require('node:fs'); const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'x-')); ";
  const clean = runInTmp(process.execPath, ["-e", make + "fs.rmSync(dir, { recursive: true }); fs.writeFileSync(process.env.TMPDIR + '/node-compile-cache', '')"]);
  assert.deepEqual([clean.status, clean.left], [0, []]);
  const leaky = runInTmp(process.execPath, ["-e", make]);
  assert.equal(leaky.status, 0);
  assert.equal(leaky.left.length, 1, "a leaked directory was not seen");
  assert.match(leftoverMessage("leaky", leaky.left), /^TMP_LEFTOVER leaky left 1 entries behind: x-/);
  assert.deepEqual(mine().filter((name) => !before.has(name) && existsSync(name)), []);
  assert.equal(runInTmp(process.execPath, ["-e", "process.exit(3)"]).status, 3);
  console.log("TMP_RUN_SELF_TEST_PASS cases=3");
}

if (process.argv.includes("--self-test")) selfTest();
else {
  const at = process.argv.indexOf("--");
  assert.ok(at > 0 && process.argv[at + 1], "usage: tmp-run.mjs -- command args");
  const [command, ...args] = process.argv.slice(at + 1);
  const result = runInTmp(command, args);
  if (result.error) console.error(String(result.error.message));
  if (result.left.length > 0) console.error(leftoverMessage([command, ...args.slice(0, 3)].join(" "), result.left));
  process.exitCode = result.status || (result.left.length > 0 ? 1 : 0);
}
