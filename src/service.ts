import { trafficMeter } from "./traffic.js";
import { createHmac } from "node:crypto";
import { voiceLimits } from "./voice/limits.js";
import { bridgedVoiceRooms, RoomLimitsPublisher, roomLimits } from "./voice/room-limits.js";
import { readFileSync } from "node:fs";
import { AlertEngine, ALERT_RULES } from "./alerts.js";
import { relayBlocks } from "./relay-blocks.js";
import { relaysBelowFloor, connectivityFeatures } from "./connectivity.js";
import { flapGateway, injectInteractions, injectPublishBurst, killGateway, startChaosControl } from "./probe-faults.js";
import { publishMeter } from "./publish-meter.js";
import { publishGate } from "./publish-gate.js";
import { backupStatus } from "./backup.js";
import { healthStatus, type VoiceActivity } from "./voice/activity.js";
import { recordStart } from "./restarts.js";
import { dirname, join } from "node:path";
import { loadConfigFromEnvFile } from "./config.js";
import { Logger } from "./logger.js";
import { Ledger, ownsState } from "./ledger.js";
import { MappingStore } from "./mapping.js";
import { SyncEngine } from "./sync/engine.js";
import { MockAdapter } from "./adapters/mock.js";
import { degradedFeatures, DiscordAdapter, gatewayIntents } from "./adapters/discord.js";
import { HealthServer } from "./health.js";
import { Metrics, renderPrometheus, type MetricSample } from "./observability.js";
import { ownerHex, resolveServerId } from "./identity.js";
import { BridgeEchoStore } from "./sync/echo.js";
import { ForumBridge, type ForumPool } from "./forum/bridge.js";
import { CarryGate } from "./live/carry.js";
import { discordChannelAccess, discordViewAccess, readSideChats } from "./live/carry-access.js";
import { ChannelListFollow, liveFollowPorts } from "./live/channel-follow.js";
import type { SideChatReport } from "./live/side-chats.js";
import { hostFamilies } from "./voice/host-network.js";
import { ForumStore } from "./forum/store.js";
import { NostrAdapter } from "./adapters/nostr.js";
import { VoiceReflection } from "./voice/reflection.js";
import { RadioController, RADIO_DEFAULTS } from "./radio/controller.js";
import { MessageLinks } from "./live/links.js";
import { zellousVoiceRoomId } from "./voice/presence.js";
import { voiceBridgePubkey } from "./voice/zellous.js";
import { SoundboardBoard } from "./soundboard/board.js";
import { GuestPresence } from "./guests/engine.js";
import { RelayGuestPublisher } from "./guests/publisher.js";
import { GUESTS_HEARTBEAT_MS } from "./guests/events.js";
import { guestVoiceHandler } from "./guests/voice-state.js";
import { profileFromParts } from "./live/profile.js";
import { bridgeSecretKey, bridgeStateKey, publicKeyHex } from "./identity.js";
import type { BridgeRole } from "./live/bridge-role.js";
import { SoundEnforcer } from "./soundboard/enforce.js";
import { AudioSettings } from "./voice/audio-settings.js";
import { setRadioResampler } from "./radio/decoder.js";
import { setClipLimits } from "./soundboard/media.js";
import { guildChannels } from "./discord-channels.js";
import { QualityPolicy } from "./voice/quality-policy.js";
import { channelListReads, discordRequestWithToken, onDiscordRateLimit, writeSamples } from "./discord-rest.js";
import { ClipPlayer } from "./soundboard/player.js";
import { SbCommands, type SbInteraction } from "./soundboard/commands.js";
import { registerSbCommands, SOUND_COMMANDS, type SbRegistration } from "./soundboard/register.js";
import { REPORTS_COMMAND, ReportsCommand, type ReportInteraction } from "./reports/command.js";
import { identityLinks } from "./live/identity-links.js";
import { handleLink, LINK_COMMAND, UNLINK_COMMAND, type LinkInteraction } from "./live/link-command.js";
import { RadioCommand } from "./radio/command.js";
import { chimePcm, VoiceFeedback } from "./voice/feedback.js";
import { Welcome, WELCOME_HEADING, welcomeText } from "./live/welcome.js";
import { zellousJoinLink } from "./live/join.js";
import { channelRoot, discordMessageKey } from "./live/source.js";
import { TypingRelay } from "./live/typing.js";
import { emptyVoiceProof, voiceReadiness } from "./voice/readiness.js";
import type { BridgeAdapter } from "./types.js";
import type { Config } from "./config.js";

const STOP_STEP_CAP_MS = 6000;
const CARRY_PRIME_MS = 20000;
const CARRY_REFRESH_MS = 60000;

function sideSubscriptions(zellous: NostrAdapter): ForumPool {
  return {
    publish: (event) => zellous.pool.publish(event),
    subscribe: (id, filters, onEvent, onEose) => zellous.sidePool.subscribe(id, filters, onEvent, onEose),
    unsubscribe: (id) => zellous.sidePool.unsubscribe?.(id)
  };
}

export class BridgeService {
  private readonly metrics = new Metrics();
  private logger: Logger | null = null;
  private engine: SyncEngine | null = null;
  private health: HealthServer | null = null;
  private discord: BridgeAdapter | null = null;
  private zellous: BridgeAdapter | null = null;
  private ledger: Ledger | null = null;
  private config: Config | null = null;
  private echo: BridgeEchoStore | null = null;
  private voice: VoiceReflection | null = null;
  private forum: ForumBridge | null = null;
  private radio: RadioController | null = null;
  private sb: SbCommands | null = null;
  private enforcer: SoundEnforcer | null = null;
  private guests: GuestPresence | null = null;
  private guestPublisher: RelayGuestPublisher | null = null;
  private guestsState = "off";
  private bridgeRole: BridgeRole | null = null;
  private audio: AudioSettings | null = null;
  private voiceSeen: Record<string, unknown> | null = null;
  private voiceSeenCounts = new Map<string, { humans: number; bots: number }>();
  private voiceSeenTotals = { humans: 0, bots: 0, unknown: 0, cache: 0 };
  private guestReconcileTimer: NodeJS.Timeout | null = null;
  private quality: QualityPolicy | null = null;
  private voiceChannelBitrates = new Map<string, number>();
  private discordTierLimit = 0;
  private roomLimits: RoomLimitsPublisher | null = null;
  private roomLimitsTimer: NodeJS.Timeout | null = null;
  private bitrateTimer: NodeJS.Timeout | null = null;
  private sbPlayer: ClipPlayer | null = null;
  private sbRegistration: SbRegistration | null = null;
  private soundInteraction: ((interaction: SbInteraction) => Promise<void>) | null = null;
  private reports: ReportsCommand | null = null;
  private feedback: VoiceFeedback | null = null;
  private feedbackTimer: NodeJS.Timeout | null = null;
  private typing: TypingRelay | null = null;
  private carry: CarryGate | null = null;
  private channelList: ChannelListFollow | null = null;
  private channelListTimer: NodeJS.Timeout | null = null;
  private sideChats: SideChatReport | null = null;
  private carryTimer: NodeJS.Timeout | null = null;
  private refreshTyping: (() => void) | null = null;
  private typingTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private readonly alerts = new AlertEngine();
  private alertTimer: NodeJS.Timeout | null = null;
  private startupChannelListReads = 0;
  private droppedSeen = 0;

  async start(): Promise<void> {
    const config = loadConfigFromEnvFile();
    this.config = config;
    if (!process.env.ZDBRIDGE_READ_ONLY) process.env.ZDBRIDGE_READ_ONLY = config.liveInventoryMode === "reconcile" ? "0" : "1";
    this.logger = new Logger(config.logLevel, undefined, (level) => this.metrics.increment("log." + level));
    if (process.env.ZDBRIDGE_PROBE !== "1") this.metrics.setCounter("bridge.restarts", recordStart(config.bridgeStateDir).count);
    const owner = ownerHex(config);
    const serverId = resolveServerId(config, owner);
    const resolvedConfig = { ...config, zellousServerId: serverId };
    this.ledger = new Ledger(join(config.bridgeStateDir, "bridge-ledger.jsonl"), { rewrite: ownsState(), repair: ownsState() });
    if (this.ledger.rewritten > 0) this.logger.info("ledger rewritten without text", { records: this.ledger.rewritten });
    const mapping = new MappingStore(this.ledger);
    this.echo = new BridgeEchoStore(config.bridgeStateDir);
    const links = new MessageLinks(join(config.bridgeStateDir, "message-links.json"), createHmac("sha256", bridgeStateKey(config)).update("message-links").digest(), { upgrade: ownsState() });
    const startedAt = Date.now();
    onDiscordRateLimit((wait) => { this.metrics.increment("discord.rest_rate_limit_waits"); this.logger?.warn("discord rest rate limited, waiting", { ...wait, sinceStartMs: Date.now() - startedAt }); });
    const phase = (step: string) => this.logger?.info("bridge service start step", { step, sinceStartMs: Date.now() - startedAt });
    const audio = new AudioSettings(join(config.bridgeStateDir, "audio-settings.json"), process.env, { agcTargetRms: config.voiceAgcTargetRms, agcMaxGain: config.voiceAgcMaxGain });
    this.audio = audio;
    const sideEffects = (): void => { setRadioResampler(audio.text("radioResampler")); setClipLimits(audio.num("clipMaxMs"), audio.num("clipMaxBytes")); };
    sideEffects();
    audio.onChange(sideEffects);
    this.voice = new VoiceReflection(resolvedConfig, serverId, this.logger.child("voice"), (discordId: string) => mapping.allRooms().find((room) => room.discordId === discordId && room.type === "voice")?.name ?? null, () => mapping.allRooms().find((room) => room.type === "voice")?.name ?? null, this.metrics, audio);
    this.startBitrateWatch(config, mapping);
    void this.voice.start();
    phase("voice constructed");
    if (process.env.ZDBRIDGE_MOCK === "1") {
      this.discord = new MockAdapter("discord", serverId, config.discordGuildId);
      this.zellous = new MockAdapter("zellous", serverId, config.discordGuildId);
    } else if (process.env.ZDBRIDGE_PROBE === "1" && process.env.ZDBRIDGE_PROBE_DISCORD_MOCK === "1") {
      this.discord = new MockAdapter("discord", serverId, config.discordGuildId);
      const nostr = new NostrAdapter(resolvedConfig, serverId, this.logger.child("zellous"), mapping, this.echo!, links);
      nostr.metrics = this.metrics;
      this.zellous = nostr;
    } else {
      this.discord = new DiscordAdapter(resolvedConfig, this.logger.child("discord"), mapping, this.echo!, links);
      const nostr = new NostrAdapter(resolvedConfig, serverId, this.logger.child("zellous"), mapping, this.echo!, links);
      nostr.metrics = this.metrics;
      this.zellous = nostr;
    }
    if (this.zellous instanceof NostrAdapter) this.voice.sharePresenceFeed(this.zellous.presenceFeed);
    if (this.discord instanceof DiscordAdapter && this.zellous instanceof NostrAdapter) await this.startCarry(resolvedConfig, mapping, this.discord, this.zellous);
    this.engine = new SyncEngine(this.discord, this.zellous, this.ledger, mapping, this.logger, this.voice!);
    if (this.discord instanceof DiscordAdapter) this.engine.viewable = () => discordViewAccess(resolvedConfig);
    if (!config.discordWebhooks) this.logger.warn("degraded prefix mode: DISCORD_WEBHOOKS is off, Zellous messages post as the bot with a [name] prefix");
    await this.engine.start();
    phase("engine started");
    if (this.zellous instanceof NostrAdapter) {
      this.forum = new ForumBridge(resolvedConfig, serverId, this.logger.child("forum"), sideSubscriptions(this.zellous), () => mapping.carriedRooms().filter((room) => room.type === "forum" && /^[0-9]{17,20}$/.test(String(room.discordId ?? ""))).map((room) => String(room.discordId)).filter((id, index, all) => all.indexOf(id) === index), new ForumStore(config.bridgeStateDir), undefined, undefined, this.zellous.names, this.zellous.textModeration, this.zellous.discordAuthors);
      this.forum.rules = this.zellous.zellousRules;
      this.forum.copies = this.zellous.forumCopies();
      this.forum.start();
      const radioRooms = () => new Map(mapping.carriedRooms().filter((room) => room.type === "voice" && room.name).map((room) => [zellousVoiceRoomId(serverId, String(room.name)), String(room.name)] as [string, string]));
      this.radio = new RadioController(this.zellous.sidePool as never, serverId, radioRooms, this.voice!.radioSink(), this.logger.child("radio"), { ...RADIO_DEFAULTS, binary: config.radioFfmpeg, allowPrivate: config.radioAllowPrivateHosts, fetchMode: config.radioFetchMode });
      this.radio.start();
      if (this.audio) {
        const voice = this.voice!;
        this.quality = new QualityPolicy(this.zellous.sidePool as never, serverId, radioRooms, this.radio.roleView(), () => { const name = voice.zellousVoice().channel; return name ? zellousVoiceRoomId(serverId, String(name)) : null; }, this.audio, this.logger.child("quality"));
        this.quality.start();
        const quality = this.quality;
        this.radio.onRoles = () => quality.rolesChanged();
      }
      const board = new SoundboardBoard(this.zellous.sidePool as never, serverId, this.radio.roleView());
      board.start();
      this.enforcer = new SoundEnforcer(this.zellous.sidePool as never, serverId, radioRooms, board, this.radio.roleView(), (pubkey, ms) => this.voice?.silenceZellousPeer(pubkey, ms), this.logger.child("sound"), voiceBridgePubkey(config));
      this.enforcer.start();
      this.startBridgeRole(config, mapping);
      this.startGuests(config, serverId, mapping);
      this.startRoomLimits(config, serverId, mapping);
      this.startComforts(config, mapping);
      this.startTyping(config, serverId, mapping);
      if (config.sbCommands && this.discord instanceof DiscordAdapter) {
        this.sbPlayer = new ClipPlayer(this.voice!.clipSink());
        this.sb = new SbCommands(board, this.voice!.sbVoice(), this.sbPlayer, this.logger.child("sb"), { binary: config.radioFfmpeg, allowPrivate: config.radioAllowPrivateHosts, cooldownMs: 2500, fetchTimeoutMs: 8000, senderPubkey: voiceBridgePubkey(config), joinLink: zellousJoinLink(serverId) });
        const sb = this.sb;
        const radioCommand = new RadioCommand(() => this.radio!.snapshot(), zellousJoinLink(serverId));
        this.soundInteraction = async (incoming) => { await (incoming.commandName === "radio" ? radioCommand.handle(incoming) : sb.handle(incoming)); };
      }
      if (this.discord instanceof DiscordAdapter) this.startStaffSurfaces(config, this.discord, this.zellous);
    }
    this.metrics.set("service.started", 1);
    this.health = new HealthServer(config.healthPort, this.metrics, () => this.snapshot(), (body) => {
      if (!this.voice) return { status: 503, body: { accepted: false, reason: "VOICE_NOT_STARTED" } };
      const snapshot = this.snapshot();
      return this.voice.acceptProof(body, snapshot.degradedFeatures as string[], String(snapshot.status));
    }, { host: config.healthHost, authToken: config.healthAuthToken?.reveal() ?? null, ready: () => this.readyState(), metricsText: () => this.metricsText(), audio: this.audio });
    await this.health.start();
    this.alertTimer = setInterval(() => this.alertTick(), Number(process.env.ALERT_TICK_MS ?? 30000));
    if (process.env.ZDBRIDGE_PROBE === "1" && process.env.ZDBRIDGE_PROBE_FAULT === "publish-burst" && this.zellous instanceof NostrAdapter) setTimeout(() => injectPublishBurst((this.zellous as NostrAdapter).pool), Number(process.env.PROBE_BURST_DELAY_MS ?? 4000)).unref();
    if (process.env.ZDBRIDGE_PROBE === "1" && process.env.ZDBRIDGE_PROBE_FAULT === "chaos") startChaosControl({ flapGateway: (ms) => { const client = this.discord instanceof DiscordAdapter ? this.discord.gatewayClient : null; if (client) flapGateway(client, ms); }, killGateway: async () => { const client = this.discord instanceof DiscordAdapter ? this.discord.gatewayClient : null; if (client) await killGateway(client); } });
    if (process.env.ZDBRIDGE_PROBE === "1" && process.env.ZDBRIDGE_PROBE_FAULT === "interaction" && this.discord instanceof DiscordAdapter) { const discord = this.discord; setTimeout(() => void injectInteractions(config.discordGuildId, discord.interactionHandler, (name, content) => this.logger?.info("probe interaction reply", { name, content })), Number(process.env.PROBE_INTERACTION_DELAY_MS ?? 20000)).unref(); }
    if (process.env.ZDBRIDGE_PROBE === "1" && process.env.ZDBRIDGE_PROBE_FAULT === "error-log") setTimeout(() => this.logger?.error("probe fault injected", { fault: "error-log" }), 2000).unref();
    this.alertTimer.unref();
    this.startupChannelListReads = channelListReads();
    phase("health listening");
    const shutdown = () => { void this.stop().finally(() => setTimeout(() => process.exit(0), 100)); };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    this.logger.info("bridge service started", { guildId: config.discordGuildId, serverId, owner, mock: process.env.ZDBRIDGE_MOCK === "1" });
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    const stopStart = Date.now();
    const step = async (name: string, work: (() => Promise<unknown>) | null): Promise<void> => {
      if (!work) return;
      const begun = Date.now();
      try { await Promise.race([work(), new Promise((resolve) => setTimeout(resolve, STOP_STEP_CAP_MS).unref())]); } catch (error) { this.logger?.warn("bridge service stop step failed", { name, message: error instanceof Error ? error.message : String(error) }); }
      this.logger?.info("bridge service stop step", { name, ms: Date.now() - begun, sinceStopMs: Date.now() - stopStart });
    };
    if (this.alertTimer) { clearInterval(this.alertTimer); this.alertTimer = null; }
    if (this.bitrateTimer) { clearInterval(this.bitrateTimer); this.bitrateTimer = null; }
    if (this.guestReconcileTimer) { clearInterval(this.guestReconcileTimer); this.guestReconcileTimer = null; }
    this.forum?.stop();
    if (this.typingTimer) { clearInterval(this.typingTimer); this.typingTimer = null; }
    if (this.carryTimer) { clearInterval(this.carryTimer); this.carryTimer = null; }
    this.channelList?.stop();
    if (this.channelListTimer) { clearInterval(this.channelListTimer); this.channelListTimer = null; }
    this.typing?.stop();
    if (this.feedbackTimer) { clearInterval(this.feedbackTimer); this.feedbackTimer = null; }
    await step("voice feedback", this.feedback ? () => this.feedback!.close() : null);
    await this.radio?.stop();
    this.sbPlayer?.stop();
    this.enforcer?.stop();
    this.guests?.stop();
    this.quality?.stop();
    this.guestPublisher?.stop();
    this.bridgeRole?.close();
    this.bridgeRole = null;
    if (this.roomLimitsTimer) { clearInterval(this.roomLimitsTimer); this.roomLimitsTimer = null; }
    await Promise.all([
      step("health", this.health ? () => this.health!.stop() : null),
      step("voice", this.voice ? () => this.voice!.stop() : null),
      step("engine", this.engine ? () => this.engine!.stop() : null),
      step("discord", this.discord ? () => this.discord!.close() : null),
      step("zellous", this.zellous ? () => this.zellous!.close() : null)
    ]);
    this.metrics.set("service.started", 0);
    this.logger?.info("bridge service stopped");
  }

  async restart(): Promise<void> {
    await this.stop();
    this.stopping = false;
    await this.start();
  }

  private metricValues(): MetricSample[] {
    const state = this.ledger?.getState();
    const alertSamples: MetricSample[] = ALERT_RULES.map((rule) => ({ name: "alert." + rule.name, value: this.alerts.firing().includes(rule.name) ? 1 : 0, kind: "gauge" as const }));
    const backup: MetricSample[] = [];
    if (this.config) backup.push(...this.watchdogSamples());
    if (this.bridgeRole) backup.push(...this.bridgeRole.samples());
    if (this.carry) {
      const carry = this.carry.snapshot();
      backup.push({ name: "bridge.carry_known", value: carry.known ? 1 : 0, kind: "gauge" }, { name: "bridge.carry_channels", value: carry.carried, kind: "gauge" }, { name: "bridge.carry_not_carried", value: carry.notCarried.length, kind: "gauge" }, { name: "bridge.carry_refresh_failures", value: carry.refreshFailures, kind: "counter" }, { name: "bridge.carry_listed_hidden", value: carry.listedHidden.length, kind: "gauge" });
    }
    if (this.config && process.env.ZDBRIDGE_PROBE !== "1") {
      const status = backupStatus(process.env.BACKUP_DIR ?? join(dirname(this.config.bridgeStateDir), "backups"));
      backup.push({ name: "backup.age_seconds", value: status.ageSeconds, kind: "gauge" }, { name: "backup.last_ok", value: status.ok ? 1 : 0, kind: "gauge" });
    }
    return [
      ...this.metrics.samples(),
      ...writeSamples(),
      ...backup,
      ...(this.voice ? this.voice.metricSamples() : []),
      ...(this.voice ? this.voice.zellousForwardingSamples() : []),
      ...(this.radio ? this.radio.samples() : []),
      ...(this.sb ? this.sb.samples() : []),
      ...(this.feedback ? this.feedback.samples() : []),
      ...(this.typing ? this.typing.samples() : []),
      ...(this.zellous instanceof NostrAdapter ? [...this.zellous.textModeration.samples(), ...this.zellous.budgetSamples(), ...this.zellous.linkedBars.samples(), ...trafficMeter.samples(), ...this.zellous.voiceAdmissionSamples()] : []),
      ...(this.discord instanceof DiscordAdapter ? this.discord.samples() : []),
      ...(this.enforcer ? this.enforcer.samples() : []),
      ...(this.guests ? this.guests.samples() : []),
      ...(this.audio ? this.audio.samples() : []),
      ...this.voiceSeenSamples(),
      ...(this.quality ? this.quality.samples() : []),
      { name: "guests.enabled", value: this.guestsState === "on" ? 1 : 0, kind: "gauge" },
      ...(this.discord instanceof DiscordAdapter && this.discord.webhooks ? this.discord.webhooks.samples() : []),
      ...(this.guestPublisher ? this.guestPublisher.samples() : []),
      ...(this.zellous instanceof NostrAdapter ? [...this.zellous.writer.samples(), ...this.zellous.policySamples()] : []),
      ...(this.sbRegistration ? [{ name: "sb.commands_registered", value: this.sbRegistration.registered ? 1 : 0, kind: "gauge" as const }] : []),
      ...publishGate.samples(),
      ...publishMeter.samples(),
      ...this.connectivitySamples(),
      ...alertSamples,
      { name: "alerts.firing", value: this.alerts.firing().length, kind: "gauge" },
      { name: "bridge.uptime_seconds", value: Math.floor(process.uptime()), kind: "gauge" },
      { name: "ledger.rooms", value: state?.rooms.size ?? 0, kind: "gauge" },
      { name: "ledger.messages", value: state?.messages.size ?? 0, kind: "gauge" }
    ];
  }

  private voiceSeenSamples(): MetricSample[] {
    const out: MetricSample[] = [
      { name: "voice.humans_seen", value: this.voiceSeenTotals.humans, kind: "gauge" },
      { name: "voice.bots_seen", value: this.voiceSeenTotals.bots, kind: "gauge" },
      { name: "voice.unknown_members_seen", value: this.voiceSeenTotals.unknown, kind: "gauge" },
      { name: "voice.state_cache_size", value: this.voiceSeenTotals.cache, kind: "gauge" }
    ];
    if (this.discord instanceof DiscordAdapter) {
      out.push({ name: "voice.state_updates", value: this.discord.voiceStateUpdates, kind: "counter" });
      out.push({ name: "voice.state_update_age_seconds", value: this.discord.lastVoiceStateUpdateAt ? Math.round((Date.now() - this.discord.lastVoiceStateUpdateAt) / 1000) : -1, kind: "gauge" });
      out.push({ name: "voice.member_fetches", value: this.discord.memberFetches, kind: "counter" });
    }
    for (const [id, counts] of this.voiceSeenCounts) {
      out.push({ name: "voice.humans_seen_channel_" + id, value: counts.humans, kind: "gauge" });
      out.push({ name: "voice.bots_seen_channel_" + id, value: counts.bots, kind: "gauge" });
    }
    return out;
  }

  private startBitrateWatch(config: Config, mapping: MappingStore): void {
    const audio = this.audio;
    if (!audio || process.env.ZDBRIDGE_MOCK === "1" || process.env.ZDBRIDGE_PROBE_DISCORD_MOCK === "1") return;
    const choose = (): void => {
      const sessions = this.voice ? (this.voice.sessions() as Array<{ channelId?: string }>) : [];
      const active = sessions.map((session) => this.voiceChannelBitrates.get(String(session.channelId))).filter((value): value is number => typeof value === "number" && value > 0);
      const served = mapping.allRooms().filter((room) => room.type === "voice").map((room) => this.voiceChannelBitrates.get(String(room.discordId))).filter((value): value is number => typeof value === "number" && value > 0);
      const pool = active.length > 0 ? active : served;
      audio.setDiscordLimits(pool.length > 0 ? Math.min(...pool) : 0, this.discordTierLimit);
    };
    const refresh = async (): Promise<void> => {
      try {
        const channels = await guildChannels<{ id: string; type: number; bitrate?: number }>(config.discordToken.reveal(), config.discordGuildId);
        this.voiceChannelBitrates = new Map(channels.filter((channel) => (channel.type === 2 || channel.type === 13) && typeof channel.bitrate === "number").map((channel) => [channel.id, Number(channel.bitrate)] as [string, number]));
        const guild = await discordRequestWithToken(config.discordToken.reveal(), "GET", "/guilds/" + config.discordGuildId) as { premium_tier?: number };
        this.discordTierLimit = ([96000, 128000, 256000, 384000][Number(guild.premium_tier ?? 0)] ?? 96000);
        choose();
      } catch (error) { this.logger?.warn("discord voice channel bitrate read failed", { message: error instanceof Error ? error.message : String(error) }); }
    };
    setTimeout(() => { void refresh(); }, 3000).unref();
    this.bitrateTimer = setInterval(() => { void refresh(); }, 300000);
    this.bitrateTimer.unref();
    setInterval(choose, 10000).unref();
  }

  private startComforts(config: Config, mapping: MappingStore): void {
    if (!(this.discord instanceof DiscordAdapter) || !this.voice || process.env.ZDBRIDGE_PROBE === "1" || process.env.ZDBRIDGE_MOCK === "1") return;
    const discord = this.discord;
    const voice = this.voice;
    const log = this.logger!.child("comforts");
    const chime = new ClipPlayer(voice.clipSink(), "chime");
    this.feedback = new VoiceFeedback({ setStatus: (channelId, status) => discord.setVoiceStatus(channelId, status), notify: async (channelId, text) => { await discord.postNotice(channelId, text); }, chime: (kind) => { void chime.play(chimePcm(kind)); } }, { status: config.voiceStatus, notices: config.voiceNotices, chime: () => this.audio?.bool("joinChime") === true }, (message) => log.warn("voice feedback failed", { message: message.slice(0, 160) }));
    const feedback = this.feedback;
    this.feedbackTimer = setInterval(() => { void feedback.tick(voice.channelStates()); }, 1000);
    this.feedbackTimer.unref();
    if (!config.welcome) return;
    const welcome = new Welcome(join(config.bridgeStateDir, "welcome.json"), { find: (channelId) => discord.findOwnPin(channelId, WELCOME_HEADING), post: (channelId, text) => discord.postNotice(channelId, text), pin: (channelId, messageId) => discord.pinOwn(channelId, messageId), edit: (channelId, messageId, text) => discord.editNotice(channelId, messageId, text) }, (message, channelId) => log.warn("welcome message not pinned or updated", { channelId, message: message.slice(0, 160) }), welcomeText(zellousJoinLink(resolveServerId(config, ownerHex(config)))));
    const round = async (): Promise<void> => {
      const live = new Set(await discord.textChannelIds());
      const bridged = [...new Set(mapping.carriedRooms().map((room) => String(room.discordId ?? "")))].filter((id) => live.has(id));
      let pinned = 0;
      for (const channelId of bridged) {
        if (this.stopping) return;
        if (await welcome.ensure(channelId)) { pinned += 1; await new Promise((resolve) => setTimeout(resolve, 3000)); }
      }
      log.info("welcome messages checked", { channels: bridged.length, pinned, posted: welcome.posted, edited: welcome.edited });
    };
    let running = false;
    const guarded = (): void => { if (running || this.stopping) return; running = true; void round().catch((error: unknown) => log.warn("welcome round failed", { message: error instanceof Error ? error.message : String(error) })).finally(() => { running = false; }); };
    setTimeout(guarded, 60000).unref();
    setInterval(guarded, 3600000).unref();
  }

  private async startCarry(config: Config, mapping: MappingStore, discord: DiscordAdapter, zellous: NostrAdapter): Promise<void> {
    const log = this.logger!.child("carry");
    const gate: CarryGate = new CarryGate({
      discord: () => discordChannelAccess(config),
      list: () => zellous.listedChannels(),
      failed: (message) => log.warn("discord channel access not read", { message: message.slice(0, 160) }),
      changed: (notCarried) => {
        log.info("channels not carried", { known: gate.known(), notCarried });
        this.voice?.dropUncarried((id) => gate.carries(id));
        this.refreshTyping?.();
      }
    });
    this.carry = gate;
    mapping.restrictTo((id) => gate.carries(id));
    const deadline = Date.now() + (process.env.ZDBRIDGE_PROBE === "1" ? 0 : CARRY_PRIME_MS);
    await gate.refresh();
    while (!gate.known() && Date.now() < deadline) {
      await zellous.snapshot();
      if (gate.known()) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await gate.refresh();
    }
    const readChats = (): void => { void readSideChats(config, (id) => gate.carries(id)).then((report) => { this.sideChats = report; }).catch((error: unknown) => log.warn("voice channel chats not checked", { message: error instanceof Error ? error.message.slice(0, 160) : String(error) })); };
    if (process.env.ZDBRIDGE_PROBE !== "1" && process.env.ZDBRIDGE_MOCK !== "1") {
      const follow = new ChannelListFollow(liveFollowPorts(config, resolveServerId(config, ownerHex(config)), (message, fields) => log.info(message, fields)));
      this.channelList = follow;
      zellous.listFollowsDiscord = true;
      follow.changed(90000);
      this.channelListTimer = setInterval(() => { follow.changed(); }, 600000);
      this.channelListTimer.unref();
    }
    zellous.onChannelList(() => { gate.announce(); readChats(); });
    let pending: NodeJS.Timeout | null = null;
    discord.accessChanged = () => { this.channelList?.changed(); pending ??= setTimeout(() => { pending = null; void gate.refresh().then(readChats); }, 500); };
    this.carryTimer = setInterval(() => { void gate.refresh().then(readChats); }, CARRY_REFRESH_MS);
    readChats();
    this.carryTimer.unref();
    gate.announce();
    if (!gate.known()) log.warn("channel list or discord access still unknown, nothing is carried until both are read");
  }

  private startTyping(config: Config, serverId: string, mapping: MappingStore): void {
    if (!(this.discord instanceof DiscordAdapter) || !(this.zellous instanceof NostrAdapter) || process.env.ZDBRIDGE_PROBE === "1" || process.env.ZDBRIDGE_MOCK === "1") return;
    const discord = this.discord;
    const zellous = this.zellous;
    const log = this.logger!.child("typing");
    const typing = new TypingRelay({
      rootFor: (channelId) => channelRoot(serverId, channelId),
      keyFor: (userId) => zellous.writer.keyFor(userId),
      publish: (event) => zellous.pool.publish(event),
      announce: (userId, name, avatarUrl) => { zellous.writer.publishProfile(userId, name, avatarUrl); },
      subscribe: (id, filters, onEvent) => { zellous.sidePool.subscribe(id, filters, onEvent); },
      unsubscribe: (id) => { zellous.sidePool.unsubscribe?.(id); },
      post: (channelId) => discord.startTyping(channelId),
      allowed: (pubkey, channelId) => zellous.textModeration.clear(pubkey) && zellous.zellousRules.refused({ pubkey }, channelId, "typing") === null,
      silenced: (pubkey, channelId) => zellous.discordAuthors.refused(pubkey, channelId, "typing") !== null,
      failed: (message) => log.warn("typing not shown in discord", { message: message.slice(0, 160) })
    });
    this.typing = typing;
    discord.onTyping((typist) => { typing.fromDiscord(typist); });
    const refresh = async (): Promise<void> => {
      if (this.stopping) return;
      const live = new Set(await discord.chatChannelIds());
      typing.watch([...new Set(mapping.carriedRooms().map((room) => String(room.discordId ?? "")))].filter((id) => live.has(id)));
    };
    const guarded = (): void => { void refresh().catch((error: unknown) => log.warn("typing channel list failed", { message: error instanceof Error ? error.message : String(error) })); };
    this.refreshTyping = guarded;
    setTimeout(guarded, 3000).unref();
    this.typingTimer = setInterval(guarded, 600000);
    this.typingTimer.unref();
  }

  private startBridgeRole(config: Config, mapping: MappingStore): void {
    if (!(this.zellous instanceof NostrAdapter)) return;
    const log = this.logger!.child("bridge-role");
    const configured = bridgeSecretKey(config);
    this.bridgeRole = this.zellous.bridgeRole({
      stateKey: bridgeStateKey(config),
      ownerKey: publicKeyHex(configured) === ownerHex(config) ? configured : null,
      voicePubkey: voiceBridgePubkey(config),
      voiceRooms: () => mapping.carriedRooms().filter((room) => room.type === "voice" && room.name && room.discordId).map((room) => ({ name: String(room.name), channelId: "room-" + String(room.discordId) })),
      log: (level, message, detail) => log[level](message, detail)
    });
    this.bridgeRole.onSigner((key) => { this.guestPublisher?.resign(key); this.roomLimits?.resign(key); });
    this.bridgeRole.start();
  }

  private startGuests(config: Config, serverId: string, mapping: MappingStore): void {
    if (!config.voiceGuests) { this.guestsState = "disabled"; return; }
    if (!(this.discord instanceof DiscordAdapter) || !(this.zellous instanceof NostrAdapter) || !this.voice) { this.guestsState = "unavailable"; return; }
    if (!this.bridgeRole) { this.guestsState = "unavailable"; return; }
    const secret = this.bridgeRole.signingKey();
    const roomFor = (channelId: string): string | null => {
      for (const room of mapping.carriedRooms()) if ((room.type === "voice" || room.type === "stage") && room.discordId === channelId && room.name) return zellousVoiceRoomId(serverId, String(room.name));
      return null;
    };
    this.guestPublisher = new RelayGuestPublisher(this.zellous.pool as never, secret, serverId, this.logger!.child("guests"));
    const roomIds = (): string[] => mapping.allRooms().filter((room) => (room.type === "voice" || room.type === "stage") && room.name).map((room) => zellousVoiceRoomId(serverId, String(room.name)));
    this.guests = new GuestPresence(roomFor, this.guestPublisher, undefined, roomIds);
    this.guests.start();
    const guests = this.guests;
    this.discord.voiceStateHandler = guestVoiceHandler(guests, (userId, hint) => profileFromParts(config.discordGuildId, userId, hint));
    this.voice.setSpeakingListener((userId, speaking) => guests.setSpeaking(userId, speaking));
    const bridged = new Map<string, string>();
    const textIdentity = (userId: string): string => {
      const known = bridged.get(userId) ?? publicKeyHex(discordMessageKey(config, userId));
      bridged.set(userId, known);
      return known;
    };
    this.voice.setGuestAliases((channelName) => guests.guestsIn(zellousVoiceRoomId(serverId, channelName)).map((guest) => ({ id: guest.id, targets: ["guest:" + guest.id, guest.id, textIdentity(guest.id)] })));
    this.guestsState = "on";
    const discord = this.discord;
    const reconcile = (): void => {
      try {
        const snapshot = discord.voiceStateSnapshot();
        const mapped = new Map<string, { name: string; type: string }>();
        for (const room of mapping.allRooms()) if ((room.type === "voice" || room.type === "stage") && room.discordId) mapped.set(String(room.discordId), { name: String(room.name), type: String(room.type) });
        const channels = new Map<string, { id: string; name: string | null; type: number | null; mapped: boolean; humans: number; bots: number; unknown: number; members: Array<Record<string, unknown>> }>();
        for (const channel of discord.voiceChannelList()) channels.set(channel.id, { id: channel.id, name: channel.name, type: channel.type, mapped: mapped.has(channel.id), humans: 0, bots: 0, unknown: 0, members: [] });
        const present: Array<{ channelId: string; info: { id: string; name: string; avatar: string; selfMute: boolean; selfDeaf: boolean } }> = [];
        let unknown = 0;
        for (const state of snapshot) {
          if (!state.channelId) continue;
          const entry = channels.get(state.channelId) ?? { id: state.channelId, name: state.channelName, type: state.channelType, mapped: mapped.has(state.channelId), humans: 0, bots: 0, unknown: 0, members: [] };
          channels.set(state.channelId, entry);
          if (state.bot === true) entry.bots += 1;
          else if (state.bot === null) { entry.unknown += 1; unknown += 1; }
          else entry.humans += 1;
          entry.members.push({ userId: state.userId, bot: state.bot, selfMute: state.selfMute || state.serverMute, selfDeaf: state.selfDeaf || state.serverDeaf, memberKnown: state.memberKnown });
          if (state.bot === false) {
            const profile = profileFromParts(config.discordGuildId, state.userId, state.hint);
            present.push({ channelId: state.channelId, info: { id: state.userId, name: profile.name, avatar: profile.avatarUrl, selfMute: state.selfMute || state.serverMute, selfDeaf: state.selfDeaf || state.serverDeaf } });
          }
        }
        const fixed = guests.reconcile(present);
        if (fixed.joined + fixed.left + fixed.changed > 0) this.logger?.warn("guest roster reconciled against the voice state cache", { ...fixed });
        this.voiceSeenCounts = new Map([...channels.values()].map((entry) => [entry.id, { humans: entry.humans, bots: entry.bots }] as [string, { humans: number; bots: number }]));
        this.voiceSeenTotals = { humans: [...channels.values()].reduce((sum, entry) => sum + entry.humans, 0), bots: [...channels.values()].reduce((sum, entry) => sum + entry.bots, 0), unknown, cache: snapshot.length };
        this.voiceSeen = { at: new Date().toISOString(), cacheSize: snapshot.length, unknownMembers: unknown, updatesSeen: discord.voiceStateUpdates, lastUpdateAt: discord.lastVoiceStateUpdateAt ? new Date(discord.lastVoiceStateUpdateAt).toISOString() : null, memberFetches: discord.memberFetches, reconciled: { joined: guests.reconcileJoined, left: guests.reconcileLeft, changed: guests.reconcileChanged }, channels: [...channels.values()].map((entry) => ({ ...entry, type: entry.type })) };
      } catch (error) { this.logger?.warn("voice state reconcile failed", { message: error instanceof Error ? error.message : String(error) }); }
    };
    this.guestReconcileTimer = setInterval(reconcile, 15000);
    this.guestReconcileTimer.unref();
    setTimeout(reconcile, 4000).unref();
  }

  private startRoomLimits(config: Config, serverId: string, mapping: MappingStore): void {
    if (process.env.ZDBRIDGE_PROBE === "1" || !(this.zellous instanceof NostrAdapter) || !this.voice) return;
    if (!this.bridgeRole) return;
    const secret = this.bridgeRole.signingKey();
    this.roomLimits = new RoomLimitsPublisher(this.zellous.pool as never, secret, serverId, (message) => this.logger?.warn("room limits publish failed", { message }));
    this.roomLimitsTimer = setInterval(() => {
      try {
        if (!this.audio || !this.voice || !this.discordTierLimit) return;
        const view = this.voice.zellousHub();
        for (const room of bridgedVoiceRooms(mapping.carriedRooms())) {
          const here = view.room === room.name;
          const limits = this.limits(here ? view : { ...view, room: null, hub: "idle", otherHubAudio: null, policy: null, forwarding: null });
          if (limits) this.roomLimits?.offer(zellousVoiceRoomId(serverId, room.name), roomLimits(limits, room.discordId, here ? this.voice.moderation() : null));
        }
      } catch (error) { this.logger?.warn("room limits tick failed", { message: error instanceof Error ? error.message : String(error) }); }
    }, 20000);
    this.roomLimitsTimer.unref();
  }

  private watchdogSamples(): MetricSample[] {
    if (!this.config) return [];
    let state: { restarts?: number[]; circuitOpenAt?: number | null; capHits?: number } = {};
    try { state = JSON.parse(readFileSync(join(this.config.bridgeStateDir, "watchdog.json"), "utf8")) as typeof state; } catch (error) { if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return [
      { name: "watchdog.restarts_last_hour", value: (state.restarts ?? []).filter((at) => Date.now() - at < 3600000).length, kind: "gauge" },
      { name: "watchdog.circuit_open", value: typeof state.circuitOpenAt === "number" ? 1 : 0, kind: "gauge" },
      { name: "watchdog.cap_hits", value: state.capHits ?? 0, kind: "counter" }
    ];
  }

  private connectivitySamples(): MetricSample[] {
    const gateway = this.discord instanceof DiscordAdapter ? this.discord.gatewayState() : null;
    const relays = this.zellous instanceof NostrAdapter ? this.zellous.relayState() : null;
    const out: MetricSample[] = [];
    if (gateway) out.push({ name: "discord.gateway.ready", value: gateway.ready ? 1 : 0, kind: "gauge" }, { name: "discord.gateway.down", value: gateway.ready ? 0 : 1, kind: "gauge" }, { name: "discord.gateway.ping_ms", value: gateway.pingMs, kind: "gauge" }, { name: "discord.gateway.disconnects", value: gateway.disconnects, kind: "counter" }, { name: "discord.gateway.reconnecting", value: gateway.reconnecting, kind: "counter" }, { name: "discord.gateway.resumes", value: gateway.resumes, kind: "counter" }, { name: "discord.gateway.rebuilds", value: gateway.rebuilds, kind: "counter" }, { name: "discord.gateway.recovering", value: gateway.recovering ? 1 : 0, kind: "gauge" });
    if (relays) out.push({ name: "relays.configured", value: relays.configured.length, kind: "gauge" }, { name: "relays.connected", value: relays.connected.length, kind: "gauge" }, { name: "relays.below_quorum", value: relays.connected.length < Math.min(relays.quorum, relays.configured.length) ? 1 : 0, kind: "gauge" }, { name: "relays.at_floor", value: relaysBelowFloor(relays) ? 1 : 0, kind: "gauge" }, ...relayBlocks.samples());
    return out;
  }

  private alertTick(): void {
    const values: Record<string, number> = {};
    for (const sample of this.metricValues()) values[sample.name] = sample.value;
    this.alerts.record({ at: Date.now(), values });
    const droppedNow = (values["publish.dropped"] ?? 0);
    if (droppedNow > this.droppedSeen) this.logger?.warn("publish queue dropped events", { dropped: droppedNow - this.droppedSeen, total: droppedNow, overflow: values["publish.dropped_overflow"] ?? 0, stale: values["publish.dropped_stale"] ?? 0 });
    this.droppedSeen = droppedNow;
    if (this.guests && this.guestPublisher && this.guestPublisher.rosterOverdueMs() > 2 * GUESTS_HEARTBEAT_MS) {
      this.logger?.warn("guest roster stale, republishing", { ageMs: this.guestPublisher.rosterAgeMs(), rooms: this.guestPublisher.roomCount() });
      this.guests.republishAll();
    }
    const transition = this.alerts.evaluate(Date.now());
    for (const name of transition.opened) this.logger?.warn("alert firing", { alert: name, severity: this.alerts.rule(name)?.severity, describe: this.alerts.rule(name)?.describe });
    for (const name of transition.resolved) this.logger?.info("alert resolved", { alert: name });
  }

  metricsText(): string {
    return renderPrometheus(this.metricValues());
  }

  readyState(): { ready: boolean; reason?: string } {
    if (this.stopping) return { ready: false, reason: "STOPPING" };
    if (!this.engine) return { ready: false, reason: "ENGINE_NOT_STARTED" };
    return { ready: true };
  }

  private limits(view?: ReturnType<VoiceReflection["zellousHub"]>): Record<string, unknown> | null {
    if (!this.audio || !this.voice) return null;
    const toDiscord = this.audio.effectiveEncode("z2d");
    const toZellous = this.audio.effectiveEncode("d2z");
    return voiceLimits({ discordTierBitrate: this.discordTierLimit || null, discordChannelBitrates: Object.fromEntries(this.voiceChannelBitrates), toDiscordBitrate: toDiscord.bitrate, toZellousBitrate: toZellous.bitrate, stereoToDiscord: !toDiscord.forceMono, stereoToZellous: !toZellous.forceMono, frameMs: 20, ...(view ?? this.voice.zellousHub()) });
  }

  private startStaffSurfaces(config: Config, discord: DiscordAdapter, zellous: NostrAdapter): void {
    discord.linkedEvents = zellous.linkedBars;
    zellous.linkedBars.start();
    if (this.voice) this.voice.linkedBar = (pubkey) => zellous.linkedBars.bar(pubkey);
    this.reports = new ReportsCommand({ guildId: config.discordGuildId, read: () => zellous.reportReader.read(), copyOf: (eventId) => zellous.reportedCopy(eventId), zellousLink: zellousJoinLink(resolveServerId(config)) });
    const reports = this.reports;
    const probe = process.env.ZDBRIDGE_PROBE === "1";
    if (!probe) zellous.watchLinks();
    discord.interactionHandler = async (interaction) => {
      const incoming = interaction as unknown as SbInteraction;
      if (incoming.commandName === REPORTS_COMMAND.name) await reports.handle(interaction as unknown as ReportInteraction);
      else if (incoming.commandName === LINK_COMMAND.name || incoming.commandName === UNLINK_COMMAND.name) { if (!probe) await handleLink(identityLinks(config.bridgeStateDir), config.discordGuildId, interaction as unknown as LinkInteraction); }
      else await this.soundInteraction?.(incoming);
    };
    const commands = [...(this.soundInteraction ? SOUND_COMMANDS : []), REPORTS_COMMAND, LINK_COMMAND, UNLINK_COMMAND];
    if (!probe) void registerSbCommands(config.discordToken.reveal(), config.discordGuildId, undefined, commands).then((result) => { this.sbRegistration = result; if (result.registered) this.logger?.info("slash commands registered", { commands: commands.map((command) => command.name) }); else this.logger?.warn("slash commands not registered", { error: result.error }); });
  }

  snapshot(): Record<string, unknown> {
    const state = this.ledger?.getState();
    const readiness = this.config ? (this.voice ? this.voice.readiness() : voiceReadiness(this.config, emptyVoiceProof())) : null;
    const gateway = this.discord instanceof DiscordAdapter && !this.stopping ? this.discord.gatewayState() : null;
    const relays = this.zellous instanceof NostrAdapter && !this.stopping ? this.zellous.relayState() : null;
    const features = this.config ? [...degradedFeatures(this.config, readiness ?? undefined), ...connectivityFeatures(gateway, relays), ...(this.radio ? this.radio.features() : []), ...(this.carry && !this.carry.known() ? ["channel-carry-unknown"] : []), ...(this.carry && this.carry.listedHidden().length > 0 ? ["hidden-channel-listed"] : []), ...(this.sideChats && this.sideChats.cannotCarry.length > 0 ? ["side-chat-permissions"] : []), ...(this.zellous instanceof NostrAdapter && !this.stopping && this.zellous.policyReads().health === "closed" ? ["policy-read-stale"] : []), ...(this.bridgeRole && !this.stopping ? this.bridgeRole.features() : []), ...(this.discord instanceof DiscordAdapter && this.zellous instanceof NostrAdapter && !this.stopping ? this.zellous.linkedBars.features() : [])] : ["uninitialized"];
    const activity: VoiceActivity = this.voice ? this.voice.activity() : { state: "unavailable", reason: "VOICE_UNINITIALIZED", humans: 0 };
    return {
      status: healthStatus(features, activity, this.stopping),
      ownerHex: this.config ? ownerHex(this.config) : null,
      serverId: this.config ? resolveServerId(this.config) : null,
      privilegedIntentsEnabled: this.config?.privilegedIntentsEnabled ?? false,
      gatewayIntents: this.config ? gatewayIntents(this.config).map(String) : [],
      degradedFeatures: features,
      voiceTokenCount: readiness?.voiceTokenCount ?? 0,
      voicePoolState: readiness?.voicePoolState ?? "absent",
      voiceReflectionComplete: readiness?.voiceReflectionComplete ?? false,
      voiceReadinessReason: readiness?.reason ?? "VOICE_UNINITIALIZED",
      voiceActivity: activity,
      gateway,
      relays,
      publishing: publishMeter.rates(),
      alerts: this.alerts.firing(),
      voiceIdentityCount: readiness?.identityCount ?? 0,
      voiceFrameCount: readiness?.frameCount ?? 0,
      voiceDiscordToZellousFrames: this.voice ? this.voice.liveProofState().discordToZellousFrames : 0,
      voiceZellousToDiscordFrames: this.voice ? this.voice.liveProofState().zellousToDiscordFrames : 0,
      voiceDiscordToZellousAudible: this.voice ? this.voice.liveProofState().discordToZellousAudible : 0,
      voiceZellousToDiscordAudible: this.voice ? this.voice.liveProofState().zellousToDiscordAudible : 0,
      voiceAudio: this.voice ? this.voice.audio() : null,
      voiceConnections: this.voice ? this.voice.zellousConnections() : null,
      voiceStates: this.voiceSeen,
      audioSettings: this.audio ? { ...this.audio.health(), roomPolicy: this.quality ? this.quality.health() : null } : null,
      limits: this.limits(),
      roomLimits: this.roomLimits ? { published: this.roomLimits.published, failures: this.roomLimits.failures } : null,
      voiceModeration: this.voice ? this.voice.moderation() : null,
      voicePresenceModeration: this.zellous instanceof NostrAdapter ? this.zellous.voiceAdmission() : null,
      traffic: trafficMeter.view(),
      ledgerHygiene: { unscrubbedAtLoad: this.ledger?.unscrubbed ?? 0, rewrittenAtStart: this.ledger?.rewritten ?? 0, unchangedPresenceNotWritten: this.engine?.unchangedPresence ?? 0 },
      linkedAccounts: this.zellous instanceof NostrAdapter ? this.zellous.linkedBars.view() : null,
      identityLinks: this.config ? identityLinks(this.config.bridgeStateDir).view() : null,
      reports: this.reports ? { reads: this.reports.reads, refused: this.reports.refused } : null,
      textModeration: this.zellous instanceof NostrAdapter ? { withheld: this.zellous.textModeration.withheld, unanswered: this.zellous.textModeration.unanswered } : null,
      voiceProof: this.voice ? this.voice.acceptedVoiceProof() : null,
      voiceEvidence: this.voice ? this.voice.evidence() : { source: "none", evidenceAt: null, ageMs: null },
      voiceInvalidTokenCount: this.voice ? this.voice.invalidIdentityCount() : 0,
      zellousVoiceBridge: this.voice ? this.voice.zellousVoice() : null,
      sharedVoicePresence: this.zellous instanceof NostrAdapter ? this.zellous.presenceFeed.shared : 0,
      voiceSessions: this.voice ? this.voice.sessions() : [],
      radio: this.radio ? this.radio.snapshot() : null,
      carry: this.carry ? this.carry.snapshot() : null,
      sideChats: this.sideChats,
      hostNetwork: hostFamilies(),
      channelList: this.channelList ? this.channelList.snapshot() : null,
      startup: { channelListReads: this.startupChannelListReads, channelListReadsTotal: channelListReads() },
      bridgeRole: this.bridgeRole ? this.bridgeRole.report() : null,
      policyReads: this.zellous instanceof NostrAdapter ? this.zellous.policyReads() : null,
      discordAuthors: this.zellous instanceof NostrAdapter ? { ...this.zellous.discordAuthors.report(), admitted: this.zellous.discordAdmission.admitted, admissionsFailed: this.zellous.discordAdmission.failed } : null,
      zellousRules: this.zellous instanceof NostrAdapter ? this.zellous.zellousRules.report() : null,
      webhooks: this.discord instanceof DiscordAdapter && this.discord.webhooks ? { enabled: true, ...this.discord.webhooks.mode(), sent: this.discord.webhooks.sent, fallbacks: this.discord.webhooks.fallbacks, failures: this.discord.webhooks.failures, lastError: this.discord.webhooks.lastError } : { enabled: false, mode: "degraded-prefix", hint: "DISCORD_WEBHOOKS is off: Zellous names and avatars show as a [name] prefix" },
      missedDeletions: this.discord instanceof DiscordAdapter ? this.discord.deletionBacklog() : null,
      guests: { state: this.guestsState === "on" && this.bridgeRole?.signingWith() === "none" ? "waiting-for-bridge-role" : this.guestsState, present: this.guests?.count() ?? 0, edgesSent: this.guests?.edgesSent ?? 0, rostersSent: this.guests?.rostersSent ?? 0, publishFailures: this.guestPublisher?.failures ?? 0, rooms: this.guestPublisher?.roomCount() ?? 0, lastRosterAt: this.guestPublisher?.lastRosterAt ? new Date(this.guestPublisher.lastRosterAt).toISOString() : null, lastRosterRoom: this.guestPublisher?.lastRosterRoom || null, lastRosterAgeMs: this.guestPublisher ? this.guestPublisher.rosterAgeMs() : null, heartbeatMs: GUESTS_HEARTBEAT_MS },
      soundboard: this.sb ? { registration: this.sbRegistration, plays: this.sb.plays, refusals: this.sb.refusals, errors: this.sb.errors } : null,
      rooms: state?.rooms.size ?? 0,
      messages: state?.messages.size ?? 0,
      suppressions: state?.suppressions.size ?? 0,
      checkpoints: Object.fromEntries(state?.checkpoints.entries() ?? []),
      metrics: this.metrics.snapshot()
    };
  }
}