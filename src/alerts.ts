export interface AlertSample {
  at: number;
  values: Record<string, number>;
}

export interface AlertRule {
  name: string;
  severity: "error" | "warn";
  describe: string;
  firing: (history: AlertSample[], now: number) => boolean;
}

const MINUTE = 60000;
const TICK_JITTER_MS = 1000;
const MASS_REMOVAL = 200;

function delta(history: AlertSample[], now: number, key: string, windowMs: number): number {
  const recent = history.filter((sample) => now - sample.at <= windowMs);
  if (recent.length < 2) return 0;
  return (recent[recent.length - 1].values[key] ?? 0) - (recent[0].values[key] ?? 0);
}

function steady(history: AlertSample[], now: number, key: string, forMs: number): boolean {
  const recent = history.filter((sample) => now - sample.at <= forMs + 15000);
  if (recent.length < 2) return false;
  if (recent[recent.length - 1].at - recent[0].at < forMs - TICK_JITTER_MS) return false;
  return recent.every((sample) => sample.values[key] === 1);
}

function latest(history: AlertSample[], key: string): number | undefined {
  return history.length === 0 ? undefined : history[history.length - 1].values[key];
}

export const BACKUP_STALE_SECONDS = 36 * 3600;

export const ALERT_RULES: AlertRule[] = [
  { name: "log_errors", severity: "error", describe: "an error line was logged in the last 5 minutes", firing: (history, now) => delta(history, now, "log.error", 5 * MINUTE) >= 1 },
  { name: "relay_publish_failed", severity: "error", describe: "a publish failed on every relay in the last 10 minutes", firing: (history, now) => delta(history, now, "relay.publish.failed", 10 * MINUTE) >= 1 },
  { name: "voice_reconnect_failed", severity: "error", describe: "a Discord voice reconnect attempt failed in the last 10 minutes", firing: (history, now) => delta(history, now, "voice.discord.reconnect_failures", 10 * MINUTE) >= 1 },
  { name: "voice_broken", severity: "error", describe: "humans are present and voice has been broken for a minute (see voiceActivity.reason)", firing: (history, now) => steady(history, now, "voice.broken", MINUTE) },
  { name: "backup_stale", severity: "warn", describe: "no successful backup in the last 36 hours (or the last run failed)", firing: (history) => { const age = latest(history, "backup.age_seconds"); const ok = latest(history, "backup.last_ok"); return age !== undefined && (age < 0 || age > BACKUP_STALE_SECONDS || ok === 0); } },
  { name: "discord_gateway_down", severity: "error", describe: "the Discord gateway has not been ready for a full minute", firing: (history, now) => steady(history, now, "discord.gateway.down", MINUTE) },
  { name: "relays_below_quorum", severity: "error", describe: "fewer relays are connected than the quorum for a full minute", firing: (history, now) => steady(history, now, "relays.below_quorum", MINUTE) },
  { name: "relays_at_floor", severity: "warn", describe: "fewer than four relays are usable for a full minute: at most one more can be lost before owner events miss the quorum of three", firing: (history, now) => steady(history, now, "relays.at_floor", MINUTE) },
  { name: "watchdog_restarted", severity: "error", describe: "the watchdog restarted the service in the last hour (it had died or hung)", firing: (history) => (latest(history, "watchdog.restarts_last_hour") ?? 0) >= 1 },
  { name: "watchdog_circuit_open", severity: "error", describe: "the watchdog hit its restart cap (3 an hour) while the service was down or not ready; manual intervention is required", firing: (history) => (latest(history, "watchdog.circuit_open") ?? 0) >= 1 },
  { name: "publish_dropped", severity: "error", describe: "the relay publish queue dropped events (overflow or stale) in the last 10 minutes", firing: (history, now) => delta(history, now, "publish.dropped", 10 * MINUTE) >= 1 },
  { name: "guests_roster_stale", severity: "error", describe: "a voice-guests roster is more than 90 s past its heartbeat (45 s with guests, 10 minutes for an empty room) while guests are enabled", firing: (history) => latest(history, "guests.enabled") === 1 && (latest(history, "guests.roster_overdue_seconds") ?? 0) > 90 },
  { name: "sb_commands_unregistered", severity: "warn", describe: "the /sb and /radio slash commands could not be registered on the guild at startup; check the bot's applications.commands scope (see /health soundboard.registration)", firing: (history) => latest(history, "sb.commands_registered") === 0 },
  { name: "bridge_role_blocked", severity: "warn", describe: "a bridge key is refused by the server's policy, or nothing can sign bridge state, for 5 minutes (see /health bridgeRole)", firing: (history, now) => steady(history, now, "bridge.role_blocked", 5 * MINUTE) },
  { name: "hidden_channel_listed", severity: "error", describe: "the public Zellous channel list names a channel that @everyone cannot view on Discord, for 5 minutes (see /health carry.listedHidden; npm run discover:publish republishes the list without it)", firing: (history, now) => steady(history, now, "bridge.carry_listed_hidden", 5 * MINUTE) },
  { name: "policy_read_stale", severity: "warn", describe: "the server's moderation policy has not been read from a majority of relays for 5 minutes; Zellous staff deletions wait and other rules keep their last state (see /health policyReads)", firing: (history, now) => steady(history, now, "bridge.policy_read_closed", 5 * MINUTE) },
  { name: "mass_removal", severity: "warn", describe: "deleting Discord threads or forum posts removed more than 200 bridged copies from Zellous in the last hour", firing: (history) => (latest(history, "bridge.thread_removal_copies_last_hour") ?? 0) > MASS_REMOVAL },
  { name: "voice_decode_errors", severity: "warn", describe: "100 or more Opus decode errors in the last 5 minutes", firing: (history, now) => delta(history, now, "voice.decode_errors", 5 * MINUTE) >= 100 }
];

export interface AlertTransition {
  firing: string[];
  opened: string[];
  resolved: string[];
}

export class AlertEngine {
  private readonly history: AlertSample[] = [];
  private active = new Set<string>();

  constructor(private readonly rules: AlertRule[] = ALERT_RULES, private readonly retainMs = 15 * MINUTE) {}

  record(sample: AlertSample): void {
    this.history.push(sample);
    while (this.history.length > 0 && sample.at - this.history[0].at > this.retainMs) this.history.shift();
  }

  evaluate(now: number): AlertTransition {
    const next = new Set(this.rules.filter((rule) => rule.firing(this.history, now)).map((rule) => rule.name));
    const opened = [...next].filter((name) => !this.active.has(name));
    const resolved = [...this.active].filter((name) => !next.has(name));
    this.active = next;
    return { firing: [...next], opened, resolved };
  }

  firing(): string[] {
    return [...this.active];
  }

  rule(name: string): AlertRule | undefined {
    return this.rules.find((rule) => rule.name === name);
  }
}
