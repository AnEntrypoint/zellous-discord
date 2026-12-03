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
