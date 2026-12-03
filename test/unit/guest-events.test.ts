import test from "node:test";
import assert from "node:assert/strict";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { cleanGuestName, edgeEvent, guestsContent, guestsDtag, normalizeGuest, rosterEvent } from "../../src/guests/events.js";
import { RelayGuestPublisher } from "../../src/guests/publisher.js";
import { SpeakingDetector } from "../../src/guests/speaking.js";
import type { Guest } from "../../src/guests/engine.js";

const guest = (id: string, extra: Partial<Guest> = {}): Guest => ({ id, name: "Name " + id, avatar: "https://cdn.example/a.png", selfMute: false, selfDeaf: false, since: 1700000000000, ...extra });

test("roster content follows the schema: v, ts, cleaned guests, https avatars, digit ids, duplicates and the cap", () => {
  const content = JSON.parse(guestsContent([guest("1"), guest("1", { name: "dup" }), guest("x2"), guest("3", { avatar: "http://insecure/a.png", name: " a\u0007  b " }), guest("4", { name: "" }), guest("5", { since: -3 })], 5555));
  assert.equal(content.v, 1);
  assert.equal(content.ts, 5555);
  assert.deepEqual(content.guests.map((item: Guest) => item.id), ["1", "3", "4", "5"]);
  assert.equal(content.guests[1].avatar, "");
  assert.equal(content.guests[1].name, "a b");
  assert.equal(content.guests[2].name, "Discord user");
  assert.equal(content.guests[3].since, 0);
  const many = JSON.parse(guestsContent(Array.from({ length: 150 }, (_, index) => guest(String(index + 1))), 1));
  assert.equal(many.guests.length, 99);
  assert.equal(cleanGuestName("x".repeat(100)).length, 64);
  assert.equal(normalizeGuest(guest("12345678901234567890123456")), null);
});

test("events are signed by the key, carry the exact d, s, r, u and ms tags and verify", () => {
  const key = generateSecretKey();
  const roster = rosterEvent(key, "owner:server", "zellousabc", [guest("7")], 1800000000, 1800000000123);
  assert.equal(roster.kind, 30078);
  assert.equal(roster.pubkey, getPublicKey(key));
  assert.deepEqual(roster.tags, [["d", guestsDtag("zellousabc")], ["s", "owner:server"]]);
  assert.equal(verifyEvent(roster), true);
  const edge = edgeEvent(key, "zellousabc", "7", true, 1800000000456);
  assert.equal(edge.kind, 20043);
  assert.equal(edge.created_at, 1800000000);
  assert.deepEqual(edge.tags, [["r", "zellousabc"], ["u", "7"], ["s", "1"], ["ms", "1800000000456"], ["expiration", "1800000010"]]);
  assert.equal(edge.content, "");
  assert.equal(verifyEvent(edge), true);
  assert.deepEqual(edgeEvent(key, "r", "7", false, 5000).tags[2], ["s", "0"]);
});

test("the publisher raises created_at per publish, heartbeats while guests are present and keeps heartbeating the empty roster", async () => {
  const key = generateSecretKey();
  const sent: Array<{ kind: number; created_at: number; content: string }> = [];
  let clock = 1_800_000_000_000;
  const publisher = new RelayGuestPublisher({ publish: (event) => { sent.push(event as never); } }, key, "owner:server", { warn: () => undefined }, () => clock, 40, 40);
  publisher.roster("room", [guest("1")]);
  publisher.roster("room", [guest("1"), guest("2")]);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].created_at > sent[0].created_at);
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.ok(sent.length >= 4, "no heartbeat");
  assert.equal(JSON.parse(sent[sent.length - 1].content).guests.length, 2);
  publisher.roster("room", []);
  const after = sent.length;
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(JSON.parse(sent[after - 1].content).guests.length, 0);
  await new Promise((resolve) => setTimeout(resolve, 130));
  assert.ok(sent.length >= after + 2, "the empty roster stopped heartbeating");
  assert.equal(JSON.parse(sent[sent.length - 1].content).guests.length, 0);
  publisher.edge("room", "1", true);
  assert.equal(sent[sent.length - 1].kind, 20043);
  assert.equal(publisher.edgeEvents, 1);
  publisher.stop();
});

test("a failing publish is counted, never thrown", async () => {
  const key = generateSecretKey();
  const publisher = new RelayGuestPublisher({ publish: () => Promise.reject(new Error("relay down")) }, key, "owner:s", { warn: () => undefined });
  publisher.edge("room", "1", true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(publisher.failures, 1);
  const thrower = new RelayGuestPublisher({ publish: () => { throw new Error("sync"); } }, key, "owner:s", { warn: () => undefined });
  thrower.edge("room", "1", true);
  assert.equal(thrower.failures, 1);
});

test("the speaking detector starts on the first real packet, ignores silence frames and stops after the hang time", () => {
  let clock = 0;
  const events: string[] = [];
  const detector = new SpeakingDetector((user, on) => events.push(user + (on ? "+" : "-")), 350, () => clock);
  detector.packet("1", 3);
  assert.deepEqual(events, []);
  detector.packet("1", 80);
  clock = 100;
  detector.packet("1", 80);
  detector.sweep();
  assert.deepEqual(events, ["1+"]);
  clock = 440;
  detector.sweep();
  assert.deepEqual(events, ["1+"]);
  clock = 460;
  detector.sweep();
  assert.deepEqual(events, ["1+", "1-"]);
  detector.packet("2", 60);
  detector.forget("2");
  assert.deepEqual(events.slice(2), ["2+", "2-"]);
});
