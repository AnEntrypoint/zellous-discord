import test from "node:test";
import assert from "node:assert/strict";
import { TrafficMeter } from "../../src/traffic.js";

test("relay frames are counted with what the same relay and other relays already sent", () => {
  const meter = new TrafficMeter();
  const frame = (sub: string, id: string) => JSON.stringify(["EVENT", sub, { id }]);
  meter.outgoing("wss://a.example/", JSON.stringify(["REQ", "zdb-chat-988af764450d", {}, {}]));
  meter.incoming("wss://a.example", frame("zdb-chat-988af764450d", "1"));
  meter.incoming("wss://a.example", frame("zdb-chat-988af764450d", "1"));
  meter.incoming("wss://b.example", frame("zdb-chat-988af764450d", "1"));
  meter.restCall("GET", "/channels/123456789012345678/messages/223456789012345678?limit=1");
  const view = meter.view();
  assert.deepEqual([view.relays["a.example"].events, view.relays["a.example"].repeats, view.relays["a.example"].filters, view.relays["b.example"].repeats, view.relays["b.example"].otherRelayFirst], [2, 1, 2, 0, 1]);
  assert.deepEqual(Object.keys(view.subscriptions), ["zdb-chat"]);
  assert.deepEqual(view.discordRest.routes, { "GET /channels/:id/messages/:id": 1 });
});
