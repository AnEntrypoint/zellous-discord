import { existsSync, readFileSync, writeFileSync } from "node:fs";

const RUN_MS = 3 * 60 * 60 * 1000;

export async function runStartPin(path, part, tree, read, now) {
  if (part === "b" && existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved.tree === tree && now - saved.at < RUN_MS) return saved;
  }
  const record = { tree, pin: await read(), at: now };
  writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
  return record;
}

export const PAGES_INDEX = "https://anentrypoint.github.io/zellous/nostr-chat/index.html";

export async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("fetch failed " + String(response.status) + " " + url);
  return response.text();
}

export function extractPin(indexText) {
  const key = "wireweave@";
  const start = indexText.indexOf(key) + key.length;
  return indexText.slice(start, start + 40);
}

export async function readLivePin() {
  return extractPin(await fetchText(PAGES_INDEX));
}
