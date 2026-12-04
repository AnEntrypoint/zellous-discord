import { trafficMeter } from "./traffic.js";
const API = "https://discord.com/api/v10";
const MAX_RETRY_AFTER_MS = 30000;
const SERVER_ERROR_RETRIES = 3;
const NETWORK_RETRIES = 2;

export interface DiscordWait {
  method: string;
  route: string;
  waitMs: number;
  attempt: number;
}

let waited: (wait: DiscordWait) => void = () => undefined;

export function onDiscordRateLimit(listener: (wait: DiscordWait) => void): void {
  waited = listener;
}

let listReads = 0;

export function channelListReads(): number {
  return listReads;
}

export function discordRoute(path: string): string {
  return path.split("?")[0].replace(/(\/(?:webhooks|interactions)\/\d+\/)[^/]+/, "$1:token");
}

export interface DiscordFetchOptions {
  attempts?: number;
  timeoutMs?: number;
  backoffMs?: number;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function discordFetch(token: string, method: string, path: string, body?: unknown, options: DiscordFetchOptions = {}): Promise<Response> {
  if (method === "GET" && /^\/guilds\/\d+\/channels$/.test(path)) listReads += 1;
  trafficMeter.restCall(method, path);
  const attempts = options.attempts ?? 8;
  const backoff = options.backoffMs ?? 500;
  let serverErrors = 0;
  let networkErrors = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(API + path, {
        method,
        headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10000)
      });
    } catch (error) {
      networkErrors += 1;
      if (networkErrors > NETWORK_RETRIES) throw error;
      await pause(backoff * 2 ** networkErrors);
      continue;
    }
    if (response.status === 429) {
      const retry = await response.json().catch(() => ({})) as { retry_after?: number };
      const waitMs = Math.min(MAX_RETRY_AFTER_MS, Number(retry.retry_after ?? 1) * 1000 + 100);
      waited({ method, route: discordRoute(path), waitMs: Math.round(waitMs), attempt: attempt + 1 });
      await pause(waitMs);
      continue;
    }
    if (response.status >= 500 && serverErrors < SERVER_ERROR_RETRIES) {
      serverErrors += 1;
      await pause(backoff * 2 ** serverErrors);
      continue;
    }
    return response;
  }
  throw new Error("Discord REST rate limit persisted");
}

export async function discordRequestWithToken(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await discordFetch(token, method, path, body);
  if (!response.ok) throw new Error("Discord REST failed with status " + String(response.status));
  return response.status === 204 ? null : await response.json();
}
