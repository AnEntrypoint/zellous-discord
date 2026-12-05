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

test("a repeat is told apart: twice for one request, again for a new request, or also on another subscription or connection", () => {
  const meter = new TrafficMeter();
  const first = {};
  const second = {};
  const url = "wss://a.example";
  const req = (socket: object, sub: string) => meter.outgoing(url, JSON.stringify(["REQ", sub, {}]), socket);
  const event = (socket: object, sub: string) => meter.incoming(url, JSON.stringify(["EVENT", sub, { id: "abcdef0123456789" }]), socket);
  req(first, "chat-live");
  event(first, "chat-live");
  event(first, "chat-live");
  req(first, "chat-live");
  event(first, "chat-live");
  req(first, "pages");
  event(first, "pages");
  event(second, "chat-live");
  const pairs = meter.view().pairs["a.example"];
  assert.deepEqual([pairs["chat-live"].events, pairs["chat-live"].twiceForOneReq, pairs["chat-live"].againForNewReq, pairs["chat-live"].alsoElsewhere, pairs["chat-live"].reqs], [4, 1, 1, 1, 2]);
  assert.deepEqual([pairs.pages.events, pairs.pages.alsoElsewhere], [1, 1]);
  assert.equal(meter.view().relays["a.example"].repeats, 4);
});
