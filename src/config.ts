import type { BudgetOptions } from "./live/author-budget.js";
import { readFileSync } from "node:fs";
import { z } from "zod";
import type { LogLevel } from "./logger.js";
import { parseMentionMap } from "./live/render.js";

export const LIVE_WIREWEAVE_PIN = "de263a5ebcd6372aa69ead2a6e15109ad6e3b500";
export const DEVELOPMENT_WIREWEAVE_PIN = "4508d66ff4cd3fde31959cc8b998810f367be321";
export const LIVE_PAGES_URL = "https://anentrypoint.github.io/zellous/";
export const OWNER_NPUB = "npub1nz90wez9p4cj3csw35csqnhmw9lazz4l6709wgjyvkrrmq2xsugsx4cz42";
export const OWNER_HEX = "988af764450d7128e20e8d31004efb717fd10abfd79e57224465863d81468711";
export const REQUIRED_SERVER_ID = OWNER_HEX + ":discord-367741339393327104";
export const CLIENT_DEFAULT_RELAYS = [
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://relay.nostr.net",
  "wss://nostr.sathoarder.com",
  "wss://purplerelay.com",
  "wss://x.kojira.io"
];
export const BRIDGE_RELAYS = [
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://relay.nostr.net",
  "wss://nostr.sathoarder.com",
  "wss://purplerelay.com",
  "wss://x.kojira.io"
];
export const BRIDGE_RELAY_QUORUM = 3;
export const BRIDGE_RELAY_FLOOR = 4;
export const RELAY_LIMIT_PER_MINUTE = 120;
export const DEFAULT_RELAYS = BRIDGE_RELAYS;

export class SecretString {
  private readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  reveal(): string {
    return this.value;
  }

  toString(): string {
    return "[REDACTED]";
  }

  toJSON(): string {
    return "[REDACTED]";
  }
}

export interface Config {
  discordToken: SecretString;
  discordGuildId: string;
  voiceTokens: SecretString[];
  voiceIdentityCapacity: number;
  privilegedIntentsEnabled: boolean;
  voiceTestToneHz: number;
  voiceProbeHz: number;
  voiceDiag: boolean;
  voiceUdpPortRange: [number, number] | null;
  voiceKeepalive: boolean;
  voiceStableHub: boolean;
  voiceJoins: boolean;
  voiceGuests: boolean;
  discordWebhooks: boolean;
  mentionMap: Map<string, string>;
  zellousBudget: BudgetOptions;
  voiceAgcTargetRms: number;
  voiceAgcMaxGain: number;
  radioFfmpeg: string;
  radioAllowPrivateHosts: boolean;
  radioFetchMode: "bridge" | "ffmpeg";
  sbCommands: boolean;
  voiceStatus: boolean;
  voiceNotices: boolean;
  welcome: boolean;
  voiceBridgeOffererPrefix: string;
  voiceTestToneBurstMs: number;
  voiceTestToneIntervalMs: number;
  nostrRelays: string[];
  relaySource: string;
  zellousServerId: string;
  zellousServerDTag: string;
  zellousServerName: string;
  zellousServerOwnerHex: string;
  bridgeStateDir: string;
  bridgePrivateKeyHex: SecretString | null;
  logLevel: LogLevel;
  healthPort: number;
  healthHost: string;
  relayPublishBurst: number;
  relayPublishPerMinute: number;
  relayDailyCaps: string;
  relayIpBudgetPerMinute: number;
  healthAuthToken: SecretString | null;
  reconcileIntervalMs: number;
  heartbeatMs: number;
  liveInventoryMode: "read-only" | "reconcile";
}

const schema = z.object({
  DISCORD_TOKEN: z.string().min(1),
  DISCORD_VOICE_TOKENS: z.string().default(""),
  DISCORD_PRIVILEGED_INTENTS: z.enum(["true", "false", "1", "0"]).default("false"),
  VOICE_BRIDGE_OFFERER_PREFIX: z.string().regex(/^[0-9a-f]{0,4}$/).default("fff"),
  VOICE_JOINS: z.enum(["true", "false", "1", "0"]).default("true"),
  RADIO_FFMPEG: z.string().min(1).default("ffmpeg"),
  RADIO_FETCH_MODE: z.enum(["bridge", "ffmpeg"]).default("bridge"),
  RADIO_ALLOW_PRIVATE_HOSTS: z.enum(["true", "false", "1", "0"]).default("false"),
  SB_COMMANDS: z.enum(["true", "false", "1", "0"]).default("true"),
  BRIDGE_VOICE_STATUS: z.enum(["true", "false", "1", "0"]).default("true"),
  BRIDGE_VOICE_NOTICES: z.enum(["true", "false", "1", "0"]).default("true"),
  BRIDGE_WELCOME: z.enum(["true", "false", "1", "0"]).default("false"),
  VOICE_STABLE_HUB: z.enum(["true", "false", "1", "0"]).default("true"),
  VOICE_KEEPALIVE: z.enum(["true", "false", "1", "0"]).default("true"),
  VOICE_DIAG: z.enum(["true", "false", "1", "0"]).default("false"),
  VOICE_UDP_PORT_RANGE: z.string().regex(/^$|^[0-9]{4,5}-[0-9]{4,5}$/).default(""),
  VOICE_PROBE_HZ: z.coerce.number().min(0).max(20000).default(0),
  DISCORD_WEBHOOKS: z.enum(["true", "false", "1", "0"]).default("true"),
  BRIDGE_MENTION_MAP: z.string().default(""),
  VOICE_GUESTS: z.enum(["true", "false", "1", "0"]).default("true"),
  VOICE_AGC_TARGET_RMS: z.coerce.number().min(0).max(12000).default(4500),
  VOICE_AGC_MAX_GAIN: z.coerce.number().min(1).max(8).default(3),
  VOICE_TEST_TONE_HZ: z.coerce.number().min(0).max(20000).default(0),
  VOICE_TEST_TONE_BURST_MS: z.coerce.number().min(20).max(5000).default(2000),
  VOICE_TEST_TONE_INTERVAL_MS: z.coerce.number().min(5000).max(3600000).default(10000),
  DISCORD_GUILD_ID: z.string().regex(/^[0-9]{17,20}$/).default("367741339393327104"),
  NOSTR_RELAYS: z.string().default(BRIDGE_RELAYS.join(",")),
  ZELLOUS_RELAYS: z.string().default(""),
  ZELLOUS_SERVER_ID: z.string().default("auto"),
  ZELLOUS_SERVER_D_TAG: z.string().min(1).default("discord-367741339393327104"),
  ZELLOUS_SERVER_NAME: z.string().default(""),
  ZELLOUS_SERVER_OWNER_HEX: z.string().regex(/^[0-9a-f]{64}$/).default(OWNER_HEX),
  BRIDGE_STATE_DIR: z.string().min(1).default("./data"),
  BRIDGE_PRIVATE_KEY_HEX: z.string().default(""),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  HEALTH_PORT: z.coerce.number().int().min(0).max(65535).default(8789),
  HEALTH_HOST: z.string().min(1).default("127.0.0.1"),
  RELAY_PUBLISH_BURST: z.coerce.number().int().min(1).max(120).default(30),
  RELAY_PUBLISH_PER_MINUTE: z.coerce.number().int().min(1).max(120).default(84),
  BRIDGE_ZELLOUS_AUTHOR_BURST: z.coerce.number().int().min(1).max(1000).default(15),
  BRIDGE_ZELLOUS_AUTHOR_PER_MINUTE: z.coerce.number().int().min(1).max(1000).default(30),
  BRIDGE_ZELLOUS_TOTAL_BURST: z.coerce.number().int().min(1).max(5000).default(60),
  BRIDGE_ZELLOUS_TOTAL_PER_MINUTE: z.coerce.number().int().min(1).max(5000).default(120),
  RELAY_DAILY_CAPS: z.string().default("wss://purplerelay.com=2000"),
  RELAY_IP_BUDGET_PER_MINUTE: z.coerce.number().int().min(10).max(120).default(100),
  HEALTH_AUTH_TOKEN: z.string().default(""),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1000).default(60000),
  HEARTBEAT_MS: z.coerce.number().int().min(1000).default(15000),
  LIVE_INVENTORY_MODE: z.enum(["read-only", "reconcile"]).default("read-only")
});

export function parseEnvText(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of text.split(String.fromCharCode(10))) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const index = line.indexOf("=");
    const key = line.slice(0, index).replace("export ", "").trim();
    let value = line.slice(index + 1).trim();
    const first = value.charCodeAt(0);
    const last = value.charCodeAt(value.length - 1);
    if ((first === 34 && last === 34) || (first === 39 && last === 39)) value = value.slice(1, -1);
    result[key] = value;
  }
  return result;
}

function isPlaceholder(value: string): boolean {
  return value.length === 0 || value.startsWith("replace-with") || value.startsWith("<") || value.startsWith("your-") || value.startsWith("[");
}

function parseRelays(value: string): string[] {
  const relays = value.split(",").map((item) => item.trim()).filter(Boolean);
  const probe = process.env.ZDBRIDGE_PROBE === "1";
  if (relays.length === 0 || relays.some((relay) => !(relay.startsWith("wss://") || (probe && relay.startsWith("ws://127.0.0.1:"))))) throw new Error("Relay override must be comma-separated wss URLs");
  return relays;
}

function selectedRelays(parsed: { NOSTR_RELAYS: string; ZELLOUS_RELAYS: string }): { value: string; source: string } {
  const live = BRIDGE_RELAYS.join(",");
  const override = parsed.ZELLOUS_RELAYS.trim();
  if (override) return { value: override, source: "ZELLOUS_RELAYS" };
  const legacy = parsed.NOSTR_RELAYS.trim();
  if (legacy && legacy !== live) return { value: legacy, source: "NOSTR_RELAYS" };
  return { value: live, source: "bridge-relay-set" };
}

function parseVoiceTokens(pool: string, environment: Record<string, string>): SecretString[] {
  const values = pool.split(",").map((item) => item.trim()).filter((value) => value.length > 0 && !isPlaceholder(value));
  for (let index = 1; index <= 64; index += 1) {
    const value = environment["DISCORD_VOICE_TOKEN_" + String(index)];
    if (value && !isPlaceholder(value)) values.push(value);
  }
  const unique = [...new Set(values)];
  if (unique.length !== values.length) throw new Error("DISCORD_VOICE_TOKENS contains a duplicate token");
  return unique.map((value) => new SecretString(value));
}

export function loadConfig(environment: Record<string, string>): Config {
  const parsed = schema.parse(environment);
  const voiceTokens = parseVoiceTokens(parsed.DISCORD_VOICE_TOKENS, environment);
  const relays = selectedRelays(parsed);
  if (isPlaceholder(parsed.DISCORD_TOKEN)) throw new Error("DISCORD_TOKEN must not be a placeholder");
  if (parsed.RELAY_PUBLISH_BURST + parsed.RELAY_PUBLISH_PER_MINUTE > RELAY_LIMIT_PER_MINUTE) throw new Error("RELAY_PUBLISH_BURST plus RELAY_PUBLISH_PER_MINUTE must not exceed " + String(RELAY_LIMIT_PER_MINUTE) + ", the per-minute limit of the strictest relay");
  if (parsed.BRIDGE_PRIVATE_KEY_HEX && !/^[0-9a-fA-F]{64}$/.test(parsed.BRIDGE_PRIVATE_KEY_HEX)) throw new Error("BRIDGE_PRIVATE_KEY_HEX must be 64 hex characters");
  return {
    discordToken: new SecretString(parsed.DISCORD_TOKEN),
    discordGuildId: parsed.DISCORD_GUILD_ID,
    voiceTokens,
    voiceIdentityCapacity: voiceTokens.length,
    privilegedIntentsEnabled: parsed.DISCORD_PRIVILEGED_INTENTS === "true" || parsed.DISCORD_PRIVILEGED_INTENTS === "1",
    voiceTestToneHz: parsed.VOICE_TEST_TONE_HZ,
    discordWebhooks: parsed.DISCORD_WEBHOOKS === "true" || parsed.DISCORD_WEBHOOKS === "1",
    mentionMap: parseMentionMap(parsed.BRIDGE_MENTION_MAP ?? ""),
    voiceGuests: parsed.VOICE_GUESTS === "true" || parsed.VOICE_GUESTS === "1",
    voiceAgcTargetRms: parsed.VOICE_AGC_TARGET_RMS,
    voiceAgcMaxGain: parsed.VOICE_AGC_MAX_GAIN,
    voiceProbeHz: parsed.VOICE_PROBE_HZ,
    voiceDiag: parsed.VOICE_DIAG === "true" || parsed.VOICE_DIAG === "1",
    voiceUdpPortRange: parsed.VOICE_UDP_PORT_RANGE ? parsed.VOICE_UDP_PORT_RANGE.split("-").map(Number) as [number, number] : null,
    voiceKeepalive: parsed.VOICE_KEEPALIVE === "true" || parsed.VOICE_KEEPALIVE === "1",
    voiceStableHub: parsed.VOICE_STABLE_HUB === "true" || parsed.VOICE_STABLE_HUB === "1",
    voiceJoins: parsed.VOICE_JOINS === "true" || parsed.VOICE_JOINS === "1",
    radioFfmpeg: parsed.RADIO_FFMPEG,
    radioFetchMode: parsed.RADIO_FETCH_MODE,
    radioAllowPrivateHosts: parsed.RADIO_ALLOW_PRIVATE_HOSTS === "true" || parsed.RADIO_ALLOW_PRIVATE_HOSTS === "1",
    sbCommands: parsed.SB_COMMANDS === "true" || parsed.SB_COMMANDS === "1",
    voiceStatus: parsed.BRIDGE_VOICE_STATUS === "true" || parsed.BRIDGE_VOICE_STATUS === "1",
    voiceNotices: parsed.BRIDGE_VOICE_NOTICES === "true" || parsed.BRIDGE_VOICE_NOTICES === "1",
    welcome: parsed.BRIDGE_WELCOME === "true" || parsed.BRIDGE_WELCOME === "1",
    voiceBridgeOffererPrefix: parsed.VOICE_BRIDGE_OFFERER_PREFIX,
    voiceTestToneBurstMs: parsed.VOICE_TEST_TONE_BURST_MS,
    voiceTestToneIntervalMs: parsed.VOICE_TEST_TONE_INTERVAL_MS,
    nostrRelays: parseRelays(relays.value),
    relaySource: relays.source,
    zellousServerId: parsed.ZELLOUS_SERVER_ID,
    zellousServerDTag: parsed.ZELLOUS_SERVER_D_TAG,
    zellousServerName: parsed.ZELLOUS_SERVER_NAME,
    zellousServerOwnerHex: parsed.ZELLOUS_SERVER_OWNER_HEX,
    bridgeStateDir: parsed.BRIDGE_STATE_DIR,
    bridgePrivateKeyHex: parsed.BRIDGE_PRIVATE_KEY_HEX ? new SecretString(parsed.BRIDGE_PRIVATE_KEY_HEX) : null,
    logLevel: parsed.LOG_LEVEL,
    healthPort: parsed.HEALTH_PORT,
    healthHost: parsed.HEALTH_HOST,
    relayPublishBurst: parsed.RELAY_PUBLISH_BURST,
    relayPublishPerMinute: parsed.RELAY_PUBLISH_PER_MINUTE,
    zellousBudget: { authorBurst: parsed.BRIDGE_ZELLOUS_AUTHOR_BURST, authorPerMinute: parsed.BRIDGE_ZELLOUS_AUTHOR_PER_MINUTE, totalBurst: parsed.BRIDGE_ZELLOUS_TOTAL_BURST, totalPerMinute: parsed.BRIDGE_ZELLOUS_TOTAL_PER_MINUTE },
    relayDailyCaps: parsed.RELAY_DAILY_CAPS,
    relayIpBudgetPerMinute: parsed.RELAY_IP_BUDGET_PER_MINUTE,
    healthAuthToken: parsed.HEALTH_AUTH_TOKEN ? new SecretString(parsed.HEALTH_AUTH_TOKEN) : null,
    reconcileIntervalMs: parsed.RECONCILE_INTERVAL_MS,
    heartbeatMs: parsed.HEARTBEAT_MS,
    liveInventoryMode: parsed.LIVE_INVENTORY_MODE
  };
}

export function loadConfigFromEnvFile(path = ".env", overrides: Record<string, string> = process.env as Record<string, string>): Config {
  let fileValues: Record<string, string> = {};
  try { fileValues = parseEnvText(readFileSync(path, "utf8")); } catch { fileValues = {}; }
  return loadConfig({ ...fileValues, ...overrides });
}