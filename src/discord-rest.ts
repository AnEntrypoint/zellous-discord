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
const writes = { recovered: 0, retried: 0, unconfirmed: 0 };

export function writeSamples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
  return [
    { name: "discord.write_recovered", value: writes.recovered, kind: "counter" },
    { name: "discord.write_retried", value: writes.retried, kind: "counter" },
    { name: "discord.write_unconfirmed", value: writes.unconfirmed, kind: "counter" }
  ];
}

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
  once?: boolean;
}

export class AmbiguousWrite extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmbiguousWrite";
  }
}

class DiscordStatusError extends Error {}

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
      if (options.once) throw new AmbiguousWrite("Discord write not confirmed: " + (error instanceof Error ? error.message : "network error").slice(0, 80));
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
    if (response.status >= 500 && options.once) throw new AmbiguousWrite("Discord write not confirmed: status " + String(response.status));
    if (response.status >= 500 && serverErrors < SERVER_ERROR_RETRIES) {
      serverErrors += 1;
      await pause(backoff * 2 ** serverErrors);
      continue;
    }
    return response;
  }
  throw new Error("Discord REST rate limit persisted");
}

const MESSAGE_POST = /^\/channels\/(\d+)\/messages$/;
const THREAD_POST = /^\/channels\/(\d+)\/threads$/;
const channelGuilds = new Map<string, string>();
const WEBHOOK_POST = /^\/webhooks\/(\d+)\/([^/?]+)(?:\?(.*))?$/;
const CLOCK_SKEW_MS = 5000;
const selves = new Map<string, string>();
const hookChannels = new Map<string, string>();

export interface PostOnceOptions {
  timeoutMs?: number;
  settleMs?: number;
  tries?: number;
}

export function snowflakeMs(id: string): number {
  return Number((BigInt(id) >> 22n) + 1420070400000n);
}

async function readJson(token: string, path: string): Promise<unknown> {
  const response = await discordFetch(token, "GET", path, undefined, { attempts: 3 });
  if (!response.ok) throw new DiscordStatusError("Discord REST failed with status " + String(response.status));
  return await response.json();
}

async function findThread(token: string, path: string, body: { name?: unknown }, since: number): Promise<unknown | null> {
  const parent = THREAD_POST.exec(path)?.[1];
  const name = String(body.name ?? "");
  if (!parent || !name) return null;
  if (!selves.has(token)) selves.set(token, String((await readJson(token, "/users/@me") as { id?: string }).id ?? ""));
  if (!channelGuilds.has(parent)) channelGuilds.set(parent, String((await readJson(token, "/channels/" + parent) as { guild_id?: string }).guild_id ?? ""));
  const guild = channelGuilds.get(parent) ?? "";
  if (!guild) return null;
  const active = await readJson(token, "/guilds/" + guild + "/threads/active") as { threads?: Array<{ id: string; name?: string; parent_id?: string; owner_id?: string }> };
  return (active.threads ?? []).find((thread) => thread.parent_id === parent && thread.name === name && thread.owner_id === selves.get(token) && snowflakeMs(thread.id) >= since - CLOCK_SKEW_MS) ?? null;
}

async function findPosted(token: string, path: string, body: { content?: unknown }, since: number): Promise<unknown | null> {
  const content = String(body.content ?? "").trim();
  if (!content) return null;
  const channel = MESSAGE_POST.exec(path);
  const hook = WEBHOOK_POST.exec(path);
  let place = "";
  let author = "";
  if (channel) {
    place = channel[1]!;
    if (!selves.has(token)) selves.set(token, String((await readJson(token, "/users/@me") as { id?: string }).id ?? ""));
    author = selves.get(token) ?? "";
  } else if (hook) {
    const thread = new URLSearchParams(hook[3] ?? "").get("thread_id");
    const key = hook[1] + ":" + hook[2];
    if (!thread && !hookChannels.has(key)) hookChannels.set(key, String((await readJson(token, "/webhooks/" + hook[1] + "/" + hook[2]) as { channel_id?: string }).channel_id ?? ""));
    place = thread ?? hookChannels.get(key) ?? "";
    author = hook[1]!;
  }
  if (!place || !author) return null;
  const list = await readJson(token, "/channels/" + place + "/messages?limit=30") as Array<{ id: string; content?: string; webhook_id?: string | null; author?: { id?: string } }>;
  return list.find((message) => String(message.content ?? "").trim() === content && (channel ? message.author?.id === author && !message.webhook_id : message.webhook_id === author) && snowflakeMs(message.id) >= since - CLOCK_SKEW_MS) ?? null;
}

export async function discordPostOnce(token: string, path: string, body: { content?: unknown; name?: unknown }, options: PostOnceOptions = {}): Promise<unknown> {
  const tries = options.tries ?? 3;
  let last: unknown = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const since = Date.now();
    try {
      const response = await discordFetch(token, "POST", path, body, { once: true, timeoutMs: options.timeoutMs });
      if (!response.ok) throw new DiscordStatusError("Discord REST failed with status " + String(response.status));
      return await response.json();
    } catch (error) {
      if (error instanceof DiscordStatusError) throw error;
      last = error;
      await pause(options.settleMs ?? 3000);
      let found: unknown | null = null;
      try { found = THREAD_POST.test(path) ? await findThread(token, path, body, since) : await findPosted(token, path, body, since); } catch { found = null; }
      if (found) { writes.recovered += 1; return found; }
      if (!THREAD_POST.test(path) && !String(body.content ?? "").trim()) break;
      writes.retried += 1;
    }
  }
  writes.unconfirmed += 1;
  throw new AmbiguousWrite("Discord write not confirmed after " + String(tries) + " tries: " + (last instanceof Error ? last.message : "unknown").slice(0, 100));
}

export async function discordRequestWithToken(token: string, method: string, path: string, body?: unknown): Promise<unknown> {
  if (method === "POST" && (MESSAGE_POST.test(path) || WEBHOOK_POST.test(path) || THREAD_POST.test(path))) return await discordPostOnce(token, path, (body ?? {}) as { content?: unknown; name?: unknown });
  const response = await discordFetch(token, method, path, body);
  if (!response.ok) throw new Error("Discord REST failed with status " + String(response.status));
  return response.status === 204 ? null : await response.json();
}
