import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { ChannelVoiceState } from "./feedback.js";
import { join } from "node:path";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { CanonicalEvent, VoiceFrame } from "../types.js";
import { DiscordVoicePool } from "./discord.js";
import { VoiceIdentityLedger } from "./identity.js";
import { emptyVoiceProof, mergeVoiceProof, voiceReadiness, type VoiceProof } from "./readiness.js";
import { loadEvidence, saveEvidence, type VoiceEvidence } from "./evidence.js";
import { chmodSync } from "node:fs";
import { OpusMixer } from "./mixer.js";
import type { RadioSink } from "../radio/controller.js";
import { makeRadioSink } from "../radio/sink.js";
import { applyGain } from "../radio/controller.js";
import { AudioSettings } from "./audio-settings.js";
import type { ClipSink } from "../soundboard/player.js";
import type { PresenceFeed } from "./presence-feed.js";
import { ZellousVoiceBridge } from "./zellous.js";
import { ToneInjector } from "./tone.js";
import { Metrics, type MetricSample } from "../observability.js";
import { playbackCounters } from "./discord.js";
import { FrameClock, ssrcFor } from "./frame-clock.js";
import type { GuestAlias } from "./moderation-gate.js";
import { classifyVoice, zellousPath, type ActivitySample, type VoiceActivity } from "./activity.js";

const clocks = new Map<string, FrameClock>();

function clockFor(voiceId: string): FrameClock {
  let clock = clocks.get(voiceId);
  if (!clock) {
    if (clocks.size >= 256) clocks.clear();
    clock = new FrameClock(ssrcFor(voiceId));
    clocks.set(voiceId, clock);
  }
  return clock;
}

function frameFromVoiceEvent(event: CanonicalEvent): VoiceFrame | null {
  const voice = event.payload.voice as { opusPayload?: string; identity?: string; userId?: string; direction?: string } | undefined;
  if (!voice?.opusPayload) return null;
  const direction = voice.direction === "zellous-to-discord" ? "zellous-to-discord" : "discord-to-zellous";
  return { voiceId: String(voice.userId ?? voice.identity ?? event.sourceId), direction, opusPayload: voice.opusPayload, ...clockFor(String(voice.userId ?? voice.identity ?? event.sourceId)).next(), sampleRate: 48000, channels: 2, codec: "opus", marker: false };
}

export class VoiceReflection {
  private readonly discordPool: DiscordVoicePool;
  private readonly identities: VoiceIdentityLedger;
  private proof: VoiceProof = emptyVoiceProof();
  private started = false;
  private readonly zellousBridge: ZellousVoiceBridge;
  private readonly discordHumans = new Map<string, Set<string>>();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly proofPath: string;
  private carried: VoiceEvidence | null = null;
  private lastSavedKey = "";
  private lastSaveAt = 0;
  private readonly toZellousMixer: OpusMixer;
  private readonly toDiscordMixer: OpusMixer;
  private bridgeChannelId: string | null = null;
  private readonly tone: ToneInjector | null;
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly mixClock = new FrameClock(ssrcFor("zellous-mix"));
  private readonly activitySamples: ActivitySample[] = [];
  private readonly pendingSince = new Map<string, number>();
  private readonly joinTimers = new Map<string, NodeJS.Timeout>();
  private readonly joinAttempts = new Map<string, number>();
  joinGraceMs = 20000;
  linkedBar: (pubkey: string) => "banned" | "timed-out" | null = () => null;
  joinRetryBaseMs = 2000;

  constructor(private readonly config: Config, private readonly serverId: string, private readonly logger: Logger, private readonly channelName: (discordId: string) => string | null = () => null, private readonly parkName: () => string | null = () => null, private readonly metrics: Metrics = new Metrics(), readonly settings: AudioSettings = new AudioSettings(null, {}, { agcTargetRms: config.voiceAgcTargetRms, agcMaxGain: config.voiceAgcMaxGain })) {
    this.discordPool = new DiscordVoicePool(config);
    this.discordPool.onEvent = (event, detail) => {
      if (event === "voice reconnect failed") { this.metrics.increment("voice.discord.reconnect_failures"); this.logger.warn(event, detail); return; }
      if (event === "voice connection lost") this.metrics.increment("voice.discord.connection_lost");
      if (event === "voice connection restored") this.metrics.increment("voice.discord.reconnects");
      this.logger.info(event, detail);
    };
    this.zellousBridge = new ZellousVoiceBridge(config, serverId, logger, (peer, opus) => this.fromZellous(peer, opus));
    this.zellousBridge.linkedBar = (pubkey) => this.linkedBar(pubkey);
    this.toZellousMixer = new OpusMixer((opus, _active, real) => { if (this.zellousBridge.writeOpus(opus) && real > 0) this.countDiscordToZellous(); }, 20, config.voiceTestToneHz, 15000, null, this.settings, "d2z");
    this.toDiscordMixer = new OpusMixer((opus) => this.writeDiscord(opus), 20, config.voiceProbeHz, 15000, null, this.settings, "z2d");
    this.timers.push(setInterval(() => { this.zellousBridge.logCounters(); }, 5000).unref());
    this.tone = config.voiceTestToneHz > 0 ? new ToneInjector(this.toZellousMixer, config.voiceTestToneHz, config.voiceTestToneBurstMs, config.voiceTestToneIntervalMs, () => this.zellousBridge.state().connected, join(config.bridgeStateDir, "tone-bursts.jsonl"), () => ({ rtpSent: this.zellousBridge.mediaCounters().sent, syntheticFrames: this.toZellousMixer.counters().syntheticFramesOut })) : null;
    this.tone?.start();
    this.timers.push(setInterval(() => { this.syncAudible(); this.persistEvidence(); }, 15000).unref());
    this.timers.push(setInterval(() => { this.sampleActivity(); }, 5000).unref());
    this.toZellousMixer.start();
    this.toDiscordMixer.start();
    this.identities = new VoiceIdentityLedger(config.bridgeStateDir);
    this.proofPath = join(config.bridgeStateDir, "voice-proof.json");
    this.loadProof();
  }

  async start(): Promise<void> {
    this.started = true;
    try {
      const probed = await this.discordPool.probe();
      this.logger.info("voice token probe", { usable: probed.usable, invalid: probed.invalid, duplicate: probed.duplicate });
    } catch (error) { this.logger.warn("voice token probe failed", { message: error instanceof Error ? error.message : String(error) }); }
    await this.park();
  }

  private async park(): Promise<void> {
    if (!this.started || !this.config.voiceJoins || this.discordHumans.size > 0) return;
    const name = this.parkName();
    if (name && this.zellousBridge.state().channel === null) await this.zellousBridge.join(name);
  }

  async ingest(event: CanonicalEvent): Promise<void> {
    if (!event.operation.startsWith("voice.")) return;
    if (!this.started) return;
    if ((event.source === "discord" || event.source === "zellous") && (event.operation === "voice.join" || event.operation === "voice.leave")) {
      this.followHuman(event);
      return;
    }
    const frame = frameFromVoiceEvent(event);
    if (!frame) return;
    if (frame.direction === "zellous-to-discord") this.toDiscordMixer.push(frame.voiceId, Buffer.from(frame.opusPayload, "base64"));
  }

  dropUncarried(carries: (channelId: string) => boolean): void {
    for (const [channelId, humans] of this.discordHumans) {
      if (carries(channelId)) continue;
      for (const userId of humans) this.followHuman({ source: "discord", operation: "voice.leave", sourceId: userId, payload: { voice: { userId, channelId: null } } } as unknown as CanonicalEvent);
    }
  }

  private followHuman(event: CanonicalEvent): void {
    const voice = event.payload.voice as { userId?: string; channelId?: string | null; bot?: boolean; guildId?: string } | undefined;
    const userId = String(voice?.userId ?? event.sourceId);
    if (!this.config.voiceJoins || !userId || voice?.bot === true) return;
    if (voice?.guildId && voice.guildId !== this.config.discordGuildId) return;
    const previous = this.chains.get(userId) ?? Promise.resolve();
    const next = previous.then(async () => {
      if (event.operation === "voice.leave" || !voice?.channelId) {
        const identity = this.discordPool.leave(userId);
        if (identity) this.logger.info("voice bot left channel", { identity, humanUserId: userId });
        this.refreshIdentityCount();
        await this.releaseDiscordHuman(userId);
        return;
      }
      if (!/^[0-9]{17,20}$/.test(voice.channelId)) {
        this.logger.warn("voice channel is not a Discord snowflake", { channelId: voice.channelId, humanUserId: userId });
        return;
      }
      await this.holdDiscordHuman(userId, voice.channelId);
      await this.joinHuman(userId, voice.channelId);
    }).catch((error: unknown) => {
      this.logger.error("voice bot join failed", { humanUserId: userId, message: error instanceof Error ? error.message : String(error) });
      if (voice?.channelId) this.scheduleJoinRetry(userId, voice.channelId);
    });
    this.chains.set(userId, next);
  }

  private async joinHuman(userId: string, channelId: string): Promise<void> {
    const joined = await this.discordPool.join(this.config.discordGuildId, channelId, userId, (identity, frame) => this.acceptDiscordFrame(identity, frame));
    if (!joined) {
      this.logger.warn("voice pool has no free identity", { humanUserId: userId, capacity: this.discordPool.capacity() });
      this.scheduleJoinRetry(userId, channelId);
      return;
    }
    this.logger.info("voice bot joined channel", { identity: joined.identity, botUserId: joined.botUserId, channelId: joined.channelId, humanUserId: userId, moved: joined.moved, shared: joined.shared });
    this.joinAttempts.delete(userId);
    this.pendingSince.delete(channelId);
    this.refreshIdentityCount();
    if (joined.shared) this.proof = { ...this.proof, mixedAudio: true };
  }

  private scheduleJoinRetry(userId: string, channelId: string): void {
    if (!this.started || !this.discordHumans.get(channelId)?.has(userId)) return;
    const attempt = (this.joinAttempts.get(userId) ?? 0) + 1;
    this.joinAttempts.set(userId, attempt);
    this.metrics.increment("voice.discord.join_retries");
    const existing = this.joinTimers.get(userId);
    if (existing) clearTimeout(existing);
    const delay = Math.min(30000, this.joinRetryBaseMs * 2 ** Math.min(attempt - 1, 5));
    const timer = setTimeout(() => {
      this.joinTimers.delete(userId);
      if (!this.started || !this.discordHumans.get(channelId)?.has(userId)) return;
      const previous = this.chains.get(userId) ?? Promise.resolve();
      this.chains.set(userId, previous.then(() => this.joinHuman(userId, channelId)).catch((error: unknown) => {
        this.logger.error("voice bot join failed", { humanUserId: userId, message: error instanceof Error ? error.message : String(error) });
        this.scheduleJoinRetry(userId, channelId);
      }));
    }, delay);
    timer.unref();
    this.joinTimers.set(userId, timer);
  }

  private cancelJoinRetry(userId: string): void {
    const timer = this.joinTimers.get(userId);
    if (timer) clearTimeout(timer);
    this.joinTimers.delete(userId);
    this.joinAttempts.delete(userId);
  }

  private async holdDiscordHuman(userId: string, channelId: string): Promise<void> {
    await this.releaseDiscordHuman(userId);
    const set = this.discordHumans.get(channelId) ?? new Set<string>();
    set.add(userId);
    if (!this.discordPool.identityIn(channelId) && !this.pendingSince.has(channelId)) this.pendingSince.set(channelId, Date.now());
    this.discordHumans.set(channelId, set);
    const name = this.channelName(channelId);
    if (name) {
      const current = this.zellousBridge.state().channel;
      if (current && current !== name && !this.bridgeChannelId) await this.zellousBridge.leave(current);
      await this.zellousBridge.join(name);
      if (this.zellousBridge.state().channel === name) this.bridgeChannelId = channelId;
    }
  }

  private async releaseDiscordHuman(userId: string): Promise<void> {
    this.cancelJoinRetry(userId);
    for (const [channelId, set] of [...this.discordHumans.entries()]) {
      if (!set.delete(userId)) continue;
      if (set.size === 0) {
        this.discordHumans.delete(channelId);
        this.pendingSince.delete(channelId);
        const name = this.channelName(channelId);
        if (name) await this.zellousBridge.leave(name);
        if (this.bridgeChannelId === channelId) this.bridgeChannelId = null;
      }
    }
    await this.park();
  }

  private sampleActivity(): void {
    this.activitySamples.push({ at: Date.now(), discordPackets: this.toZellousMixer.counters().packetsIn, discordFrames: this.proof.discordToZellousFrames, zellousPackets: this.toDiscordMixer.counters().packetsIn, zellousFrames: this.proof.zellousToDiscordFrames });
    while (this.activitySamples.length > 12) this.activitySamples.shift();
  }

  activity(): VoiceActivity {
    const readiness = voiceReadiness(this.config, this.proof, this.discordPool.usableCount());
    let pendingHumans = 0;
    let pendingForMs = 0;
    for (const [channelId, humans] of this.discordHumans) {
      if (this.discordPool.identityIn(channelId)) continue;
      pendingHumans += humans.size;
      pendingForMs = Math.max(pendingForMs, Date.now() - (this.pendingSince.get(channelId) ?? Date.now()));
    }
    const bridge = this.zellousBridge.state();
    const verdict = classifyVoice({ pendingHumans, pendingForMs, joinGraceMs: this.joinGraceMs, poolState: readiness.voicePoolState, sessions: this.discordPool.boundIdentities().map((session) => ({ connection: session.connection, humanCount: session.humanUserIds.length })), bridgeConnected: bridge.connected, samples: this.activitySamples, now: Date.now() });
    const zellousHumans = [...this.discordHumans.values()].flatMap((humans) => [...humans]).filter((id) => !/^[0-9]{17,20}$/.test(id)).length;
    const connectedPeers = (bridge.peers ?? []).filter((peer) => peer.connection === "connected").length;
    return { ...verdict, zellousHumans, zellousToDiscord: zellousPath(zellousHumans, connectedPeers, this.activitySamples, Date.now(), this.zellousBridge.moderationView().blockedSpeakers.length) };
  }

  metricSamples(): MetricSample[] {
    const activity = this.activity();
    const live = this.liveProofState();
    const media = this.zellousBridge.mediaCounters();
    return [
      { name: "voice.frames.discord_to_zellous", value: live.discordToZellousFrames, kind: "counter" },
      { name: "voice.frames.zellous_to_discord", value: live.zellousToDiscordFrames, kind: "counter" },
      { name: "voice.audible_frames.discord_to_zellous", value: live.discordToZellousAudible, kind: "counter" },
      { name: "voice.audible_frames.zellous_to_discord", value: live.zellousToDiscordAudible, kind: "counter" },
      { name: "voice.silenced_packets.to_discord", value: this.toDiscordMixer.counters().silencedPackets, kind: "counter" },
      { name: "voice.limiter.limited_frames.to_discord", value: this.toDiscordMixer.counters().limiter.limitedFrames, kind: "counter" },
      { name: "voice.limiter.limited_frames.to_zellous", value: this.toZellousMixer.counters().limiter.limitedFrames, kind: "counter" },
      { name: "voice.limiter.over_samples.to_discord", value: this.toDiscordMixer.counters().limiter.overSamples, kind: "counter" },
      { name: "voice.limiter.over_samples.to_zellous", value: this.toZellousMixer.counters().limiter.overSamples, kind: "counter" },
      { name: "voice.rtp.sent", value: media.sent, kind: "counter" },
      { name: "voice.rtp.received", value: media.received, kind: "counter" },
      { name: "voice.rtp.sequence_gaps", value: media.sequenceGaps, kind: "counter" },
      { name: "voice.decode_errors", value: playbackCounters.decodeErrors, kind: "counter" },
      { name: "voice.discord.sessions_ready", value: this.discordPool.readyCount(), kind: "gauge" },
      { name: "voice.zellous.peers", value: this.zellousBridge.state().peers.length, kind: "gauge" },
      { name: "voice.humans", value: activity.humans, kind: "gauge" },
      { name: "voice.idle", value: activity.state === "idle" ? 1 : 0, kind: "gauge" },
      { name: "voice.active", value: activity.state === "active" ? 1 : 0, kind: "gauge" },
      { name: "voice.broken", value: activity.state === "broken" ? 1 : 0, kind: "gauge" },
      { name: "voice.unavailable", value: activity.state === "unavailable" ? 1 : 0, kind: "gauge" }
    ];
  }

  radioSink(): RadioSink {
    return makeRadioSink(() => this.zellousBridge.state().channel, this.toDiscordMixer, this.toZellousMixer, () => this.settings.num("radioGain"));
  }

  sbVoice(): { check(userId: string): { ok: true; channel: string } | { ok: false; reason: string } } {
    return {
      check: (userId: string) => {
        const channelId = [...this.discordHumans.entries()].find(([, humans]) => humans.has(userId))?.[0];
        if (!channelId) return { ok: false, reason: "NOT_IN_VOICE" };
        const name = this.channelName(channelId);
        if (!name) return { ok: false, reason: "CHANNEL_NOT_BRIDGED" };
        if (this.zellousBridge.state().channel !== name || this.bridgeChannelId !== channelId) return { ok: false, reason: "CHANNEL_NOT_SERVED" };
        return { ok: true, channel: name };
      }
    };
  }

  setSpeakingListener(listener: (userId: string, speaking: boolean) => void): void {
    this.discordPool.onSpeaking = listener;
  }

  setGuestAliases(aliases: (channelName: string) => GuestAlias[]): void {
    this.zellousBridge.setGuestAliases(aliases);
  }

  moderation() {
    return this.zellousBridge.moderationView();
  }

  silenceZellousPeer(pubkey: string, ms: number): void {
    this.toDiscordMixer.silence(pubkey, ms);
  }

  clipSink(): ClipSink {
    return {
      push: (sourceId, pcm) => { const scaled = applyGain(pcm, this.settings.num("clipGain")); const a = this.toDiscordMixer.pushPcm(sourceId, scaled, true); const b = this.toZellousMixer.pushPcm(sourceId, scaled, true); return a || b; },
      drop: (sourceId) => { this.toDiscordMixer.drop(sourceId); this.toZellousMixer.drop(sourceId); }
    };
  }

  sharePresenceFeed(feed: PresenceFeed): void {
    this.zellousBridge.presenceFeed = feed;
  }

  zellousVoice() {
    return this.zellousBridge.state();
  }

  zellousConnections() {
    return this.zellousBridge.connectionHealth();
  }

  zellousForwardingSamples() {
    return this.zellousBridge.forwardingSamples();
  }

  zellousHub() {
    return this.zellousBridge.hubView();
  }

  private refreshIdentityCount(): void {
    this.proof = { ...this.proof, identityCount: this.discordPool.readyCount() };
  }

  private acceptDiscordFrame(_identity: string, frame: VoiceFrame): void {
    this.toZellousMixer.push(frame.voiceId, Buffer.from(frame.opusPayload, "base64"));
  }

  private countDiscordToZellous(): void {
    this.syncAudible();
    this.proof = { ...this.proof, frameCount: this.proof.frameCount + 1, discordToZellousFrames: this.proof.discordToZellousFrames + 1 };
  }

  private fromZellous(peerPubkey: string, opus: Buffer): void {
    this.toDiscordMixer.push(peerPubkey, opus);
  }

  private audibleSynced = { toZellous: 0, toDiscord: 0 };

  private syncAudible(): void {
    const toZellous = this.toZellousMixer.counters().audibleFramesOut;
    const toDiscord = Object.values(this.discordPool.playedEnergy()).reduce((sum, played) => sum + played.audible, 0);
    if (toZellous === this.audibleSynced.toZellous && toDiscord === this.audibleSynced.toDiscord) return;
    this.audibleSynced = { toZellous, toDiscord };
    this.proof = { ...this.proof, discordToZellousAudible: toZellous, zellousToDiscordAudible: toDiscord };
  }

  audio() {
    return { discordToZellous: this.toZellousMixer.counters(), zellousToDiscord: this.toDiscordMixer.counters(), testTone: this.tone?.state() ?? { enabled: false, hz: 0, burstMs: 0, intervalMs: 0, bursts: 0, frames: 0 }, playerStatus: this.discordPool.playerStatuses(), discordPlayed: this.discordPool.playedEnergy() };
  }

  private writeDiscord(opus: Buffer): void {
    if (!this.bridgeChannelId) return;
    const identity = this.discordPool.identityIn(this.bridgeChannelId);
    if (!identity) return;
    const written = this.discordPool.send(identity, { voiceId: "zellous-mix", direction: "zellous-to-discord", opusPayload: opus.toString("base64"), ...this.mixClock.next(), sampleRate: 48000, channels: 2, codec: "opus", marker: false });
    if (!written) return;
    this.syncAudible();
    this.proof = { ...this.proof, frameCount: this.proof.frameCount + 1, zellousToDiscordFrames: this.proof.zellousToDiscordFrames + 1 };
  }

  private acceptedProof: { acceptedAt: string; marker: string } | null = null;

  acceptedVoiceProof() {
    return this.acceptedProof;
  }

  acceptProof(request: Record<string, unknown>, degraded: string[], status: string): { status: number; body: Record<string, unknown> } {
    const marker = typeof request.marker === "string" && /^[A-Za-z0-9-]{8,64}$/.test(request.marker) ? request.marker : null;
    if (!marker) return { status: 400, body: { accepted: false, reason: "MARKER_INVALID" } };
    const discordSource = request.discordSource === "synthetic-injector" ? "synthetic-injector" : request.discordSource === undefined || request.discordSource === "real-human" ? "real-human" : null;
    if (!discordSource) return { status: 400, body: { accepted: false, reason: "DISCORD_SOURCE_INVALID" } };
    this.syncAudible();
    const evidence = this.evidence();
    const readiness = voiceReadiness(this.config, this.effectiveProof(), this.discordPool.usableCount());
    const toneHz = Number(request.toneHz ?? 0);
    const played = Object.values(this.discordPool.playedEnergy());
    const playedProbe = Math.max(0, ...played.map((item) => item.probeRatio ?? 0));
    const injector = this.toZellousMixer.counters();
    const humans = this.sessions().some((session) => session.discordHumanCount > 0);
    const refusals: string[] = [];
    if (status !== "ok") refusals.push("STATUS_NOT_OK");
    if (degraded.length > 0) refusals.push("DEGRADED_FEATURES");
    if (!readiness.complete) refusals.push("VERDICT_INCOMPLETE");
    if (this.proof.zellousToDiscordAudible === 0) refusals.push("ZELLOUS_TO_DISCORD_SILENT");
    if (discordSource === "real-human") {
      if (evidence.source !== "live") refusals.push("LIVE_EVIDENCE_INCOMPLETE");
      if (this.proof.discordToZellousAudible === 0) refusals.push("DISCORD_TO_ZELLOUS_SILENT");
    } else {
      if (this.tone === null || !this.tone.state().enabled) refusals.push("INJECTOR_OFF");
      else if (this.tone.state().frames === 0 || injector.syntheticFramesOut === 0) refusals.push("INJECTOR_SENT_NOTHING");
      else if ((injector.output.probeRatio ?? 0) < 0.2) refusals.push("INJECTED_TONE_NOT_IN_OUTPUT");
      if (!(toneHz > 0)) refusals.push("ZELLOUS_TONE_REQUIRED");
    }
    if (toneHz > 0 && (this.config.voiceProbeHz !== toneHz || playedProbe < 0.2)) refusals.push("ZELLOUS_TONE_NOT_AT_DISCORD_PLAYER");
    if (refusals.length > 0) return { status: 409, body: { accepted: false, reason: refusals } };
    const acceptedAt = new Date().toISOString();
    const realHumanProven = discordSource === "real-human" && this.proof.discordToZellousAudible > 0 && humans;
    const record = { ...this.effectiveProof(), marker, acceptedAt, windowMs: Number(request.windowMs ?? 0), toneHz, probeRatio: playedProbe, discordSource, realHuman: { proven: realHumanProven, note: realHumanProven ? "a Discord human was audible in the live proof window" : "UNPROVEN: no speaking Discord human; awaiting a speaking Discord human or the owner's ear" }, synthetic: discordSource === "synthetic-injector" ? { hz: this.config.voiceTestToneHz, frames: this.tone?.state().frames ?? 0, outputProbeRatio: injector.output.probeRatio } : null, evidenceSource: evidence.source, hubIsBridge: this.zellousBridge.state().hubIsBridge };
    const path = this.proofPath;
    writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
    chmodSync(path, 0o600);
    this.acceptedProof = { acceptedAt, marker };
    return { status: 200, body: { accepted: true, marker, acceptedAt, discordSource, realHuman: record.realHuman } };
  }

  loadProof(): void {
    this.proof = emptyVoiceProof();
    this.carried = loadEvidence(this.config.bridgeStateDir);
    try {
      const stored = JSON.parse(readFileSync(this.proofPath, "utf8")) as { marker?: unknown; acceptedAt?: unknown };
      if (typeof stored.marker === "string" && typeof stored.acceptedAt === "string") this.acceptedProof = { marker: stored.marker, acceptedAt: stored.acceptedAt };
    } catch { this.acceptedProof = null; }
  }

  private effectiveProof(): VoiceProof {
    return mergeVoiceProof({ ...this.proof, identityCount: this.discordPool.readyCount() }, this.carried?.proof ?? null);
  }

  evidence(): { source: "live" | "persisted" | "none"; evidenceAt: string | null; ageMs: number | null } {
    const liveComplete = voiceReadiness(this.config, this.proof, this.discordPool.usableCount()).complete;
    if (liveComplete) return { source: "live", evidenceAt: new Date().toISOString(), ageMs: 0 };
    if (this.carried && voiceReadiness(this.config, this.effectiveProof(), this.discordPool.usableCount()).complete) return { source: "persisted", evidenceAt: new Date(this.carried.evidenceAt).toISOString(), ageMs: Date.now() - this.carried.evidenceAt };
    return { source: "none", evidenceAt: null, ageMs: null };
  }

  private persistEvidence(): void {
    const now = Date.now();
    if (now - this.lastSaveAt < 10000) return;
    const live = this.proof;
    if (live.discordToZellousAudible === 0 && live.zellousToDiscordAudible === 0) return;
    const merged = this.effectiveProof();
    const key = JSON.stringify(merged);
    if (key === this.lastSavedKey) return;
    this.lastSaveAt = now;
    this.lastSavedKey = key;
    try { saveEvidence(this.config.bridgeStateDir, { proof: merged, evidenceAt: now }); } catch (error) { this.logger.warn("voice evidence save failed", { message: error instanceof Error ? error.message : String(error) }); }
  }

  readiness() {
    this.syncAudible();
    this.persistEvidence();
    return voiceReadiness(this.config, this.effectiveProof(), this.discordPool.usableCount());
  }

  invalidIdentityCount(): number {
    return this.discordPool.invalidIdentityCount();
  }

  channelStates(): ChannelVoiceState[] {
    const sessions = new Map(this.discordPool.boundIdentities().map((session) => [session.channelId, session.connection]));
    const broken = this.activity().state === "broken";
    const channels = new Set([...this.discordHumans.keys(), ...sessions.keys()]);
    return [...channels].map((channelId) => {
      const humans = [...(this.discordHumans.get(channelId) ?? [])];
      const discordHumans = humans.filter((id) => /^[0-9]{17,20}$/.test(id)).length;
      const connection = sessions.get(channelId);
      return { channelId, discordHumans, zellousListeners: humans.length - discordHumans, joined: connection === "ready", healthy: connection === "ready" && !(broken && this.bridgeChannelId === channelId) };
    });
  }

  sessions(): Array<{ identity: string; botUserId: string; channelId: string; humanCount: number; discordHumanCount: number; zellousHumanCount: number; connection: string; reconnects: number }> {
    return this.discordPool.boundIdentities().map(function(session) { const discord = session.humanUserIds.filter(function(id) { return /^[0-9]{17,20}$/.test(id); }).length; return { identity: session.identity, botUserId: session.botUserId, channelId: session.channelId, humanCount: session.humanUserIds.length, discordHumanCount: discord, zellousHumanCount: session.humanUserIds.length - discord, connection: session.connection, reconnects: session.reconnects }; });
  }

  liveProofState(): VoiceProof {
    this.syncAudible();
    return { ...this.proof };
  }

  proofState(): VoiceProof {
    this.syncAudible();
    return this.effectiveProof();
  }

  async stop(): Promise<void> {
    this.lastSaveAt = 0;
    this.syncAudible();
    this.persistEvidence();
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    for (const timer of this.joinTimers.values()) clearTimeout(timer);
    this.joinTimers.clear();
    this.tone?.stop();
    this.toZellousMixer.stop();
    this.toDiscordMixer.stop();
    await this.zellousBridge.close();
    await this.discordPool.close();
    this.started = false;
  }
}
