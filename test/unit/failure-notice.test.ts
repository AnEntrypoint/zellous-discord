import assert from "node:assert/strict";
import test from "node:test";
import { failureText, NoticeLimit } from "../../src/live/failure.js";

test("a failure notice says what did not arrive and what to do", () => {
  assert.match(failureText("discord", "message.create"), /did not reach Zellous\. Edit it to try again/);
  assert.match(failureText("discord", "message.correction"), /edit did not reach Zellous/);
  assert.match(failureText("zellous", "message.create"), /did not reach Discord\. Edit it to try again/);
  assert.match(failureText("zellous", "message.delete"), /could not be removed in Discord/);
});

test("one notice a minute per place, so an outage does not flood a channel", () => {
  let at = 0;
  const limit = new NoticeLimit(() => at);
  assert.equal(limit.claim("a"), true);
  assert.equal(limit.claim("a"), false);
  assert.equal(limit.claim("b"), true);
  at += 60000;
  assert.equal(limit.claim("a"), true);
});
