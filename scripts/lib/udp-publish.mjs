import assert from "node:assert/strict";
import dgram from "node:dgram";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

export const STUN_SERVERS = [["stun.nextcloud.com", 443], ["stun.voipgate.com", 3478], ["stun.siptrunk.com", 3478]];
export const DEFAULT_RANGE = [50000, 50049];
const COOKIE = 0x2112a442;
const CHANGE_PORT = 2;
const CHANGE_BOTH = 6;

function request(change) {
  const attribute = change ? Buffer.from([0, 3, 0, 4, 0, 0, 0, change]) : Buffer.alloc(0);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(1, 0);
  header.writeUInt16BE(attribute.length, 2);
  header.writeUInt32BE(COOKIE, 4);
  randomBytes(12).copy(header, 8);
  return Buffer.concat([header, attribute]);
}

function hasOther(message) {
  for (let at = 20; at + 4 <= message.length;) {
    const [type, length] = [message.readUInt16BE(at), message.readUInt16BE(at + 2)];
    if (type === 0x802c || type === 0x0005) return true;
    at += 4 + length + ((4 - (length % 4)) % 4);
  }
  return false;
}

function exchange(socket, [host, port], change, { tries, stepMs }) {
  return new Promise(function(resolve) {
    const message = request(change);
    let sent = 0;
    const finish = function(value) { clearInterval(timer); socket.off("message", heard); resolve(value); };
    const heard = function(reply, from) { if (reply.length >= 20 && reply.subarray(8, 20).equals(message.subarray(8, 20)) && reply.readUInt16BE(0) === 0x0101) finish({ reply, from }); };
    const send = function() { sent += 1; if (sent > tries) return finish(null); socket.send(message, port, host, function() {}); };
    const timer = setInterval(send, stepMs);
    socket.on("message", heard);
    send();
  });
}

async function bound(range) {
  for (let port = range[0]; port <= range[1]; port += 1) {
    const socket = dgram.createSocket("udp4");
    const free = await new Promise(function(resolve) {
      socket.once("error", function() { resolve(false); });
      socket.bind(port, function() { resolve(true); });
    });
    if (free) { socket.on("error", function() {}); return { socket, port }; }
  }
  return null;
}

export async function readUdpPublish({ range = DEFAULT_RANGE, servers = STUN_SERVERS, tries = 4, stepMs = 500 } = {}) {
  const timing = { tries, stepMs };
  const results = await Promise.all(servers.map(async function(server, index) {
    const start = range[0] + index * 7;
    const mine = await bound([start <= range[1] ? start : range[0], range[1]]);
    if (!mine) return { capable: false, unsolicited: false };
    try {
      const plain = await exchange(mine.socket, server, 0, timing);
      if (!plain || !hasOther(plain.reply)) return { capable: false, unsolicited: false };
      const changed = await Promise.all([exchange(mine.socket, server, CHANGE_PORT, timing), exchange(mine.socket, server, CHANGE_BOTH, timing)]);
      return { capable: true, unsolicited: changed.some(function(answer) { return answer && (answer.from.port !== plain.from.port || answer.from.address !== plain.from.address); }) };
    } finally { mine.socket.close(); }
  }));
  const capable = results.filter(function(result) { return result.capable; }).length;
  const unsolicited = results.filter(function(result) { return result.unsolicited; }).length;
  return { verdict: unsolicited > 0 ? "published" : capable > 0 ? "not-seen" : "unknown", capable, unsolicited, range: range.join("-") };
}

async function fakeServer(mode) {
  const main = dgram.createSocket("udp4");
  const other = dgram.createSocket("udp4");
  await Promise.all([main, other].map(function(socket) { return new Promise(function(resolve) { socket.bind(0, "127.0.0.1", resolve); }); }));
  main.on("message", function(message, from) {
    const change = message.length > 20;
    if (change && mode === "filtered") return;
    const reply = Buffer.alloc(mode === "plain" ? 20 : 32);
    reply.writeUInt16BE(0x0101, 0);
    reply.writeUInt16BE(reply.length - 20, 2);
    message.copy(reply, 4, 4, 20);
    if (mode !== "plain") { reply.writeUInt16BE(0x802c, 20); reply.writeUInt16BE(8, 22); }
    (change ? other : main).send(reply, from.port, from.address);
  });
  return { server: ["127.0.0.1", main.address().port], close: function() { main.close(); other.close(); } };
}

async function selfTest() {
  const expected = { open: "published", filtered: "not-seen", plain: "unknown" };
  for (const [mode, verdict] of Object.entries(expected)) {
    const fake = await fakeServer(mode);
    const read = await readUdpPublish({ range: [51000, 51030], servers: [fake.server], tries: 3, stepMs: 50 });
    fake.close();
    assert.equal(read.verdict, verdict, mode);
  }
  console.log("UDP_PUBLISH_SELF_TEST_PASS cases=3");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await selfTest();
