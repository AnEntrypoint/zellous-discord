import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { testChannelId } from "./lib/test-channel.mjs";

const CHANNEL = testChannelId();

export function judgePostOnce(result) {
  assert.ok(result.slowBot.copies === 1, "a bot post whose answer timed out was carried " + String(result.slowBot.copies) + " times");
  assert.ok(result.slowWebhook.copies === 1, "a webhook post whose answer timed out was carried " + String(result.slowWebhook.copies) + " times");
  assert.ok(result.control.copies >= 2, "the control did not reproduce the doubling, so this check proves nothing");
}

if (process.argv.includes("--self-test")) {
  const good = { slowBot: { copies: 1 }, slowWebhook: { copies: 1 }, control: { copies: 3 } };
  judgePostOnce(good);
  for (const bad of [{ slowBot: { copies: 2 } }, { slowWebhook: { copies: 0 } }, { control: { copies: 1 } }]) assert.throws(() => judgePostOnce({ ...good, ...bad }));
  console.log("POST_ONCE_WITNESS_SELF_TEST_PASS cases=4");
  process.exit(0);
}

const { loadConfigFromEnvFile } = await import("../dist/config.js");
const { discordFetch, discordPostOnce } = await import("../dist/discord-rest.js");
const { createDiscordRequest, sleep } = await import("./discord-rest.mjs");

const config = loadConfigFromEnvFile();
const token = config.discordToken.reveal();
const rest = createDiscordRequest(config);
const label = "zdbonce-" + randomBytes(4).toString("hex");
const created = new Set();

const realFetch = globalThis.fetch;
let loseAnswers = 0;
globalThis.fetch = async (input, init) => {
  const response = await realFetch(input, init);
  if (init?.method === "POST" && loseAnswers > 0 && String(input).includes("/api/v10/")) {
    loseAnswers -= 1;
    await response.arrayBuffer().catch(() => undefined);
    throw new TypeError("the answer was lost after Discord made the message");
  }
  return response;
};

const copies = async (needle) => (await rest("GET", "/channels/" + CHANNEL + "/messages?limit=50")).filter((item) => String(item.content ?? "").includes(needle));

async function run() {
  const hooks = (await rest("GET", "/channels/" + CHANNEL + "/webhooks")).filter((hook) => hook.name === "Zellous bridge" && hook.token);
  assert.ok(hooks.length > 0, "the bridge webhook for the test channel is missing");
  const hookPath = "/webhooks/" + hooks[0].id + "/" + hooks[0].token + "?wait=true";
  const botText = label + " bot";
  const hookText = label + " webhook";
  const controlText = label + " control";
  loseAnswers = 1;
  await discordPostOnce(token, "/channels/" + CHANNEL + "/messages", { content: botText, allowed_mentions: { parse: [] } }, { settleMs: 3000 });
  loseAnswers = 1;
  await discordPostOnce(token, hookPath, { content: hookText, username: label, allowed_mentions: { parse: [] } }, { settleMs: 3000 });
  loseAnswers = 2;
  await discordFetch(token, "POST", hookPath, { content: controlText, username: label, allowed_mentions: { parse: [] } }, { backoffMs: 300 });
  await sleep(8000);
  const result = { slowBot: { copies: (await copies(botText)).length }, slowWebhook: { copies: (await copies(hookText)).length }, control: { copies: (await copies(controlText)).length } };
  console.log("POST_ONCE_COPIES " + JSON.stringify(result));
  judgePostOnce(result);
  console.log("POST_ONCE_WITNESS_PASS label=" + label);
}

async function cleanup() {
  let left = 0;
  for (const item of await copies(label)) await rest("DELETE", "/channels/" + CHANNEL + "/messages/" + item.id).catch(() => { left += 1; });
  await sleep(2000);
  left += (await copies(label)).length;
  console.log("POST_ONCE_CLEANUP left=" + String(left));
  if (left > 0) process.exitCode = 1;
}

try { await run(); } catch (error) { console.error("POST_ONCE_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error))); process.exitCode = 1; } finally { await cleanup(); }
process.exit(process.exitCode ?? 0);
