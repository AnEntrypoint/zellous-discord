import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { loadConfig } from "../../src/config.js";
import { DiscordVoicePool } from "../../src/voice/discord.js";

class FakeConnection extends EventEmitter {
  state: { status: string } = { status: "ready" };
  subscribed = 0;
  receiverStreams: PassThrough[] = [];
  receiver = { subscribe: () => { const stream = new PassThrough(); this.receiverStreams.push(stream); return stream; } };
  subscribe() { this.subscribed += 1; }
  destroy() { if (this.state.status === "destroyed") return; this.state = { status: "destroyed" }; this.emit("destroyed"); }
}

function pool() {
  const config = loadConfig({ DISCORD_TOKEN: "control-token", DISCORD_GUILD_ID: "367741339393327104", DISCORD_VOICE_TOKENS: "token-a" });
  const instance = new DiscordVoicePool(config);
  const connections: FakeConnection[] = [];
  const events: string[] = [];
  let failNext = 0;
  instance.reconnectBaseMs = 5;
  instance.reconnectMaxMs = 20;
  instance.onEvent = (event) => { events.push(event); };
  instance.connect = async () => {
    if (failNext > 0) { failNext -= 1; throw new Error("voice not ready"); }
    const connection = new FakeConnection();
    connections.push(connection);
    return connection;
  };
  (instance as unknown as { clients: Map<number, unknown> }).clients.set(0, { user: { id: "371753800874065920" }, destroy() {} });
  return { instance, connections, events, failures: (count: number) => { failNext = count; } };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const guild = "367741339393327104";
const channel = "1070605940530880562";
const human = "111111111111111111";

test("a destroyed voice connection is rejoined, re-subscribed and reported", async () => {
  const { instance, connections, events, failures } = pool();
  await instance.join(guild, channel, human, () => undefined);
  assert.equal(instance.readyCount(), 1);
  assert.equal(connections.length, 1);
  failures(2);
  connections[0].destroy();
  assert.equal(instance.boundIdentities()[0].connection, "destroyed");
  assert.equal(instance.readyCount(), 0);
  await wait(300);
  assert.equal(connections.length, 2);
  assert.equal(instance.readyCount(), 1);
  assert.equal(instance.boundIdentities()[0].reconnects, 1);
  assert.equal(connections[1].receiverStreams.length, 1);
  assert.ok(events.includes("voice connection lost") && events.includes("voice reconnect failed") && events.includes("voice connection restored"));
  await instance.close();
});

test("leaving stops recovery and destroys per-user subscriptions", async () => {
  const { instance, connections } = pool();
  await instance.join(guild, channel, human, () => undefined);
  const stream = connections[0].receiverStreams[0];
  instance.leave(human);
  assert.equal(stream.destroyed, true);
  assert.equal(instance.identities().length, 0);
  await wait(50);
  assert.equal(connections.length, 1);
  await instance.close();
});

test("one human leaving a shared session drops only that subscription", async () => {
  const { instance, connections } = pool();
  const other = "222222222222222222";
  await instance.join(guild, channel, human, () => undefined);
  await instance.join(guild, channel, other, () => undefined);
  const [first, second] = connections[0].receiverStreams;
  instance.leave(human);
  assert.equal(first.destroyed, true);
  assert.equal(second.destroyed, false);
  assert.equal(instance.readyCount(), 1);
  await instance.close();
  assert.equal(second.destroyed, true);
});

test("closing the pool cancels a pending reconnect", async () => {
  const { instance, connections } = pool();
  await instance.join(guild, channel, human, () => undefined);
  connections[0].destroy();
  await instance.close();
  await wait(60);
  assert.equal(connections.length, 1);
});
