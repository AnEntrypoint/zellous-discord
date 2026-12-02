import assert from "node:assert/strict";
import test from "node:test";
import { ignoreMissing } from "../../src/adapters/discord.js";

test("removing something Discord no longer has is done, not a failure", () => {
  assert.doesNotThrow(() => ignoreMissing(new Error("Discord REST failed with status 404")));
  assert.throws(() => ignoreMissing(new Error("Discord REST failed with status 403")));
});
