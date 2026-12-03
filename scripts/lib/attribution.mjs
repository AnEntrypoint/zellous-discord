import assert from "node:assert/strict";
import { visibleDiscordContent } from "../../dist/live/source.js";

export function discordAttribution(message, marker) {
  if (message.webhook_id) return { form: "webhook", name: String(message.author?.username ?? ""), text: String(message.content), avatar: message.author?.avatar ?? null };
  const text = String(message.content);
  const match = /^\[(.*)\] /.exec(text);
  return { form: "prefix", name: match ? match[1] : "", text: match ? text.slice(match[0].length) : text, avatar: null, marker };
}

export function assertAttribution(message, expectedName, marker, options = {}) {
  const seen = discordAttribution(message, marker);
  if (seen.form === "webhook") {
    assert.equal(seen.name, expectedName, "webhook post is not under the Zellous name " + expectedName + " (got " + seen.name + ")");
    assert.equal(seen.text, marker, "webhook post text is not the bare message");
    if (options.avatar === true) assert.ok(seen.avatar, "webhook post has no avatar although the author has a picture: author " + expectedName);
    return seen;
  }
  assert.equal(String(message.content), visibleDiscordContent(expectedName, marker), "visible attribution mismatch for " + expectedName);
  assert.ok(!options.requireWebhook, "the message was posted with the prefix form, not through the webhook");
  return seen;
}
