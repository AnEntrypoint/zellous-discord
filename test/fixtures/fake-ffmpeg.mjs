#!/usr/bin/env node
import http from "node:http";
import https from "node:https";

const args = process.argv.slice(2);
const url = args[args.indexOf("-i") + 1] ?? "";

function frames(count, phase, hz, amp) {
  const out = Buffer.alloc(960 * 4 * count);
  for (let sample = 0; sample < 960 * count; sample += 1) {
    const value = Math.round(amp * Math.sin(phase.t));
    phase.t += (2 * Math.PI * hz) / 48000;
    out.writeInt16LE(value, sample * 4);
    out.writeInt16LE(value, sample * 4 + 2);
  }
  return out;
}

function fromStdin() {
  let first = true;
  process.stdin.on("data", (chunk) => {
    if (first) { first = false; if (chunk.toString("utf8", 0, 4) === "FAIL") process.exit(1); }
    process.stdout.write(chunk);
  });
  process.stdin.on("end", () => {
    if (first) process.exit(1);
    process.stdout.write("", () => process.exit(0));
  });
}

function fromUrl() {
  const parsed = new URL(url);
  const path = parsed.pathname;
  const hz = Number(parsed.searchParams.get("hz") ?? 523);
  const amp = Number(parsed.searchParams.get("amp") ?? 16000);
  if (path === "/fail") {
    process.stderr.write("Server returned 404 Not Found\n");
    process.exit(1);
  }
  if (path === "/silent") setInterval(() => undefined, 1000);
  else if (path === "/tone" || path === "/end") {
    const phase = { t: 0 };
    let sent = 0;
    const limit = path === "/end" ? 50 : Infinity;
    const timer = setInterval(() => {
      if (sent >= limit) { clearInterval(timer); process.exit(0); }
      process.stdout.write(frames(5, phase, hz, amp));
      sent += 5;
    }, 40);
  } else if (path === "/http") {
    const client = url.startsWith("https") ? https : http;
    client.get(url.replace("/http", "/pcm"), (response) => response.pipe(process.stdout)).on("error", () => process.exit(1));
  } else process.exit(2);
}

if (url === "pipe:0") fromStdin();
else fromUrl();
