import { relayStateFrom, type RelayState } from "../connectivity.js";
import { discordFetch } from "../discord-rest.js";
import { LinkedBars } from "../live/linked-bars.js";
import { CHECK_MS, identityLinks } from "../live/identity-links.js";
import { ReportReader } from "../reports/queue.js";
import { relayBlocks, type RelayBlock } from "../relay-blocks.js";
import { BRIDGE_RELAY_QUORUM } from "../config.js";
import { Metrics } from "../observability.js";
import type { ListedChannel } from "../live/carry.js";
import { SimplePool, type Event, type Filter } from "nostr-tools";
import type { Wireweave, WireDetail, WirePool } from "../wireweave-types.js";
import { createCanonicalEvent } from "../canonical.js";
import { channelHash } from "../nostr.js";
import type { MappingStore } from "../mapping.js";
import type { BridgeEchoStore } from "../sync/echo.js";
import type { DiscordReaction, MessageRecord, ZellousReaction } from "../types.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { mapZellousChannelToRoom, roomToZellousChannel, type ZellousChannelLike } from "../mappers.js";
import { createNodeWireweave } from "../wireweave-node.js";
import type { AdapterSnapshot, ApplyResult, BridgeAdapter, CanonicalEvent, RoomRecord, Source } from "../types.js";
import { voiceBridgePubkey } from "../voice/zellous.js";
import { zellousThreadRoots, type ThreadCandidate, type ZellousThread } from "../live/zellous-threads.js";
import { PRESENCE_LIVE_MS, VoicePresenceTracker, zellousVoiceRoomId, type PresenceTransition, type VoiceRoomRef } from "../voice/presence.js";
import { VoiceAdmission } from "../voice/admission.js";
import { join } from "node:path";
import { watchAuthors, ZellousNames } from "../live/names.js";
import { createNameRelays, createSecondLookup, policyRelays, relayRequestState, type DedicatedNamePool, type SecondLookup } from "../live/name-sources.js";
import { BRIDGE_TAG, resolveZellousMessage, rootChannelMap, editTarget } from "../live/source.js";
import { InboundLanes } from "../live/lanes.js";
import { mentionTagsOf } from "../live/mentions.js";
import { MessageLinks } from "../live/links.js";
import { AuthorBudget } from "../live/author-budget.js";
import type { ForumCopies } from "../forum/bridge.js";
import { excerpt, imetaAttachments } from "../live/render.js";
import { ZellousWriter } from "../live/zellous-writer.js";
import type { BulkRemoval, ReactionClear, ThreadRemoval } from "../live/removals.js";
import { confirmedPublish, publishWithRetry } from "../live/publish-confirm.js";
import { TextModeration, type TextModerationPorts } from "../live/text-moderation.js";
import { ModeratorNicks } from "../live/moderator-nicks.js";
import { staffOf, type PolicySource } from "../voice/moderation.js";
import { DiscordAuthors } from "../live/discord-authors.js";
import { DiscordAdmission } from "../live/discord-admission.js";
import { ZellousRules } from "../live/room-rules.js";
import { PresenceFeed } from "../voice/presence-feed.js";
import { StaffDeletions } from "../live/staff-deletions.js";
import { BridgeRole, type BridgeRolePorts } from "../live/bridge-role.js";

const NAME_WARN_EVERY_MS = 3600000;

export class NostrAdapter implements BridgeAdapter {
  readonly source: Source = "zellous";
  private readonly ww: Wireweave;
  private listeners: Array<() => void> = [];
  readonly names: ZellousNames;
  readonly writer: ZellousWriter;
  readonly textModeration: TextModeration;
  readonly linkedBars: LinkedBars;
  private linkTimer: ReturnType<typeof setInterval> | null = null;
  private readonly linkPool = new SimplePool();

  watchLinks(): void {
    const links = identityLinks(this.config.bridgeStateDir);
    let reading = false;
    this.linkTimer = setInterval(() => {
      const authors = links.watched();
      if (reading || authors.length === 0) return;
      reading = true;
      this.linkPool.querySync(this.config.nostrRelays, { kinds: [0], authors }, { maxWait: 5000 })
        .then((events) => links.read(events))
        .catch((error: unknown) => this.logger.warn("identity link read failed", { message: error instanceof Error ? error.message : String(error) }))
        .finally(() => { reading = false; });
    }, CHECK_MS);
    this.linkTimer.unref?.();
  }
  readonly reportReader: ReportReader;
  private readonly presenceModeration: TextModeration;
  private readonly moderatorNicks: ModeratorNicks;
  private admission: VoiceAdmission | null = null;
  private readonly nameRelays: DedicatedNamePool;
  private readonly moderationRelays: DedicatedNamePool;
  private readonly staffDeletions: StaffDeletions;
  readonly discordAuthors: DiscordAuthors;
  readonly discordAdmission: DiscordAdmission;
  readonly zellousRules: ZellousRules;
  private stateSigner: () => Uint8Array | null = () => null;
  private readonly watchedRelays: DedicatedNamePool;
  private readonly secondLookup: SecondLookup;
  private readonly startedAt = Date.now();
  private readonly zellousBudget: AuthorBudget;

  private readonly nameWarned = new Map<string, number>();

  readonly presenceFeed = new PresenceFeed();

  constructor(private readonly config: Config, private readonly serverId: string, private readonly logger: Logger, private readonly mapping: MappingStore, private readonly echo: BridgeEchoStore, private readonly links: MessageLinks = new MessageLinks(null)) {
    if (process.env.ZDBRIDGE_PROBE !== "1") relayBlocks.persistTo(join(config.bridgeStateDir, "relay-blocks.json"), config.nostrRelays);
    this.zellousBudget = new AuthorBudget(config.zellousBudget);
    this.ww = createNodeWireweave(config);
    this.nameRelays = createNameRelays(config.nostrRelays);
    this.watchedRelays = watchAuthors(this.nameRelays, (pubkey) => { if (pubkey !== this.publicKey && pubkey !== voiceBridgePubkey(this.config)) { this.names.prefetch(pubkey); this.textModeration.watch(pubkey); } });
    this.writer = new ZellousWriter(config, serverId, this.ww.pool, echo, links, logger, this.watchedRelays as unknown as WirePool);
    const namePool = this.nameRelays;
    this.secondLookup = createSecondLookup(config.nostrRelays);
    this.moderationRelays = createNameRelays(config.nostrRelays);
    this.staffDeletions = new StaffDeletions({
      serverId,
      relays: config.nostrRelays.length,
      pool: policyRelays(this.moderationRelays)
    });
    this.writer.staff = this.staffDeletions;
    this.discordAdmission = new DiscordAdmission({
      serverId,
      store: this.staffDeletions.policyStore(),
      signer: () => this.stateSigner(),
      publish: (event) => publishWithRetry(() => confirmedPublish(this.ww.pool, event), this.writer.retryDelays),
      log: (level, message, detail) => this.logger[level](message, detail)
    });
    this.zellousRules = new ZellousRules({
      serverId,
      memory: echo.pacing("zellous"),
      state: () => this.staffDeletions.policyStore().state(serverId),
      read: () => this.staffDeletions.reads.hasRead(),
      goodAsOf: () => this.staffDeletions.reads.goodAsOf(),
      blocked: (pubkey, route, reason) => this.logger.info("zellous content withheld from discord", { author: pubkey.slice(0, 8), route, reason })
    });
    this.discordAuthors = new DiscordAuthors({
      serverId,
      memory: echo.pacing("discord"),
      store: this.staffDeletions.policyStore(),
      read: () => this.staffDeletions.reads.hasRead(),
      admission: this.discordAdmission,
      blocked: (pubkey, route, reason) => this.logger.info("discord content withheld from zellous", { author: pubkey.slice(0, 8), route, reason })
    });
    this.writer.authors = this.discordAuthors;
    this.names = new ZellousNames(namePool, serverId, {
      overrides: { ready: () => this.moderatorNicks.ready(), get: (pubkey) => this.moderatorNicks.get(pubkey) },
      memoryPath: join(config.bridgeStateDir, "zellous-names.json"),
      direct: (filters, onEvent) => this.secondLookup.query(filters, onEvent),
      report: (outcome, pubkey) => {
        this.metrics.increment("zellous.names." + outcome);
        const key = outcome + pubkey;
        if (Date.now() - (this.nameWarned.get(key) ?? 0) < NAME_WARN_EVERY_MS) return;
        this.nameWarned.set(key, Date.now());
        if (this.nameWarned.size > 3000) this.nameWarned.delete(this.nameWarned.keys().next().value as string);
        const states = relayRequestState(namePool.relays);
        this.logger.warn(outcome === "recovered" ? "zellous name found only on the second lookup" : "zellous author has no name on any relay", { pubkey: pubkey.slice(0, 12), relaysReady: states.filter((state) => state.ready === 1).length, relaysWaiting: states.filter((state) => Number(state.queued) > 0).length });
      }
    });
    relayBlocks.onChange = (change, block) => this.logger.warn(change === "cleared" ? "relay accepts publishes again" : "relay refused a publish, backing off", { url: block.url, kind: block.kind, level: block.level, until: new Date(block.until).toISOString(), reason: block.reason });
    this.ww.pool.addEventListener("publish-status", (event) => this.countPublish(event.detail));
    this.ww.pool.addEventListener("rate-limited", () => this.metrics.increment("relay.publish.rate_limited"));
    this.ww.channels.load(this.serverId, () => {});
    void this.ww.servers.switchTo(this.serverId);
    const wire = this.ww as unknown as { policy: PolicySource; bans: { _mayModerate(serverId: string, author: string, target: string, action: string): boolean }; roles: { store: Map<string, { admins?: string[]; mods?: string[] }>; subscribe(serverId: string): void; addEventListener(name: string, listener: () => void): void } };
    wire.roles.subscribe(this.serverId);
    this.linkedBars = new LinkedBars({
      guildId: config.discordGuildId,
      accounts: identityLinks(config.bridgeStateDir).accounts,
      get: async (path) => {
        const response = await discordFetch(config.discordToken.reveal(), "GET", path, undefined, { attempts: 3 });
        return { status: response.status, body: response.ok ? await response.json() : null };
      },
      changed: () => { this.textModeration.refresh(); this.presenceModeration.refresh(); },
      report: (discordId, state) => this.logger.info("linked discord account restriction", { discordId, state: state ?? "lifted" })
    });
    const people = identityLinks(config.bridgeStateDir);
    people.barred = (pubkey) => this.linkedBars.bar(pubkey);
    people.changed = () => { void this.linkedBars.refresh(); };
    const moderationPorts = {
      serverId: this.serverId,
      linked: this.linkedBars,
      subscribe: (id, filters, onEvent, onEose) => this.moderationRelays.subscribe(id, filters, onEvent, onEose),
      unsubscribe: (id) => this.moderationRelays.unsubscribe?.(id),
      quorum: Math.min(BRIDGE_RELAY_QUORUM, config.nostrRelays.length),
      connected: () => [...(this.moderationRelays.relays?.values() ?? [])].filter((relay) => (relay as { ws?: { readyState?: number } }).ws?.readyState === 1).length,
      mayModerate: (author: string, target: string, action: string) => wire.bans._mayModerate(this.serverId, author, target, action),
      staff: () => staffOf(wire.policy, this.serverId),
      rolesKnown: () => wire.roles.store.has(this.serverId),
      blocked: (pubkey: string, route: string, reason: string) => this.logger.info("zellous content withheld from discord", { author: pubkey.slice(0, 8), route, reason })
    } satisfies TextModerationPorts;
    this.textModeration = new TextModeration(moderationPorts);
    this.presenceModeration = new TextModeration({ ...moderationPorts, subscription: "zdb-presence-moderation", everyAction: true });
    this.moderatorNicks = new ModeratorNicks({ ...moderationPorts });
    this.moderatorNicks.refresh();
    this.reportReader = new ReportReader({
      serverId: this.serverId,
      subscribe: moderationPorts.subscribe,
      unsubscribe: moderationPorts.unsubscribe,
      quorum: moderationPorts.quorum,
      rulesKnown: () => this.staffDeletions.reads.state() === "full" && wire.roles.store.has(this.serverId),
      mayResolve: (pubkey, target) => {
        if (pubkey === this.serverId.split(":")[0] || (wire.roles.store.get(this.serverId)?.admins ?? []).includes(pubkey)) return true;
        const store = this.staffDeletions.policyStore();
        const copy = this.links.byZellous(target);
        return store.decide(this.serverId, pubkey, "manage-messages").allow || (copy !== null && store.decide(this.serverId, pubkey, "manage-messages", { channel: "room-" + copy.channelId }).allow);
      },
      isFlagger: (pubkey) => ((wire.roles as unknown as { bridgeKeys?(serverId: string): string[] }).bridgeKeys?.(this.serverId) ?? []).includes(pubkey) && this.staffDeletions.policyStore().decide(this.serverId, pubkey, "bridge-flag").allow
    });
    for (const source of [wire.roles, wire.policy]) source.addEventListener("updated", () => { this.textModeration.refresh(); this.presenceModeration.refresh(); this.moderatorNicks.refresh(); });
  }

  metrics: Metrics = new Metrics();

  reportedCopy(eventId: string): string | null {
    const copy = this.links.byZellous(eventId);
    const messageId = copy?.discordIds[0];
    if (!copy || !messageId || !this.mapping.carries(copy.channelId)) return null;
    return "https://discord.com/channels/" + this.config.discordGuildId + "/" + (copy.threadId ?? copy.channelId) + "/" + messageId;
  }

  voiceAdmission() {
    return { refused: this.admission?.refused ?? 0, held: this.admission?.held() ?? [], unanswered: this.presenceModeration.unanswered };
  }

  voiceAdmissionSamples() {
    return this.admission?.samples() ?? [];
  }

  relayState(): RelayState & { requests: Array<Record<string, unknown>>; lookupRequests: Array<Record<string, unknown>>; refusals: RelayBlock[] } {
    const pool = this.ww.pool;
    return { requests: relayRequestState(pool.relays as unknown as Map<string, unknown>), lookupRequests: relayRequestState(this.nameRelays.relays as unknown as Map<string, unknown>), ...relayStateFrom(this.config.nostrRelays, pool.urls ?? [], (url) => pool.relays?.get(url)?.ws?.readyState, BRIDGE_RELAY_QUORUM, relayBlocks.urls()), refusals: relayBlocks.list() };
  }

  private async mayReact(reaction: ZellousReaction, createdAt: number): Promise<boolean> {
    if (await this.textModeration.barred(reaction.pubkey, "reaction")) return false;
    await this.zellousRules.settled();
    return !this.zellousRules.refused({ id: reaction.eventId, pubkey: reaction.pubkey, created_at: createdAt, tags: reaction.tags }, reaction.channelId, "reaction");
  }

  private countPublish(detail: unknown): void {
    const status = detail as { state?: string; failed?: number; failures?: Array<{ url?: string; reason?: string }> } | null;
    if (!status) return;
    if (status.state === "sent") this.metrics.increment("relay.publish.sent");
    if (status.state === "failed") this.metrics.increment("relay.publish.failed");
    const failed = Number(status.failed ?? 0);
    if (failed > 0) {
      this.metrics.increment("relay.publish.relay_failures", failed);
      this.logger.warn("relay publish failure", { state: status.state, failures: (status.failures ?? []).map((item) => ({ url: item.url, reason: String(item.reason ?? "").slice(0, 80) })) });
    }
  }

  bridgeRole(ports: Omit<BridgeRolePorts, "serverId" | "store" | "pool">): BridgeRole {
    const role = new BridgeRole({
      ...ports,
      serverId: this.serverId,
      store: this.staffDeletions.policyStore(),
      pool: {
        subscribe: (id, filters, onEvent) => this.moderationRelays.subscribe(id, filters, onEvent, () => undefined),
        unsubscribe: (id) => this.moderationRelays.unsubscribe?.(id)
      }
    });
    this.stateSigner = () => role.signingKey();
    this.writer.roleSigner = () => (role.signingWith() === "role" ? role.signingKey() : null);
    return role;
  }

  policyReads(): ReturnType<StaffDeletions["reads"]["report"]> {
    return this.staffDeletions.reads.report();
  }

  policySamples(): ReturnType<StaffDeletions["samples"]> {
    return [...this.staffDeletions.samples(), ...this.discordAuthors.samples(), ...this.zellousRules.samples()];
  }

  listedChannels(): ListedChannel[] {
    return (this.ww.channels.channels ?? []) as ListedChannel[];
  }

  onChannelList(listener: () => void): void {
    this.ww.channels.addEventListener("updated", listener);
    this.listeners.push(() => this.ww.channels.removeEventListener("updated", listener));
  }

  get sidePool(): WirePool {
    return this.watchedRelays as unknown as WirePool;
  }

  get pool(): WirePool {
    return this.ww.pool;
  }

  get publicKey(): string {
    return String(this.ww.auth.pubkey);
  }

  async snapshot(): Promise<AdapterSnapshot> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      const done = () => { clearTimeout(timer); resolve(); };
      this.ww.channels.addEventListener("updated", done, { once: true });
      this.ww.channels.load(this.serverId, done);
    });
    const channels = ((this.ww.channels.channels ?? []) as Array<ZellousChannelLike & { memberThread?: boolean }>).filter((channel) => !channel.memberThread);
    const rooms = channels.map((channel) => mapZellousChannelToRoom(channel, this.serverId, this.config.discordGuildId));
    return { source: this.source, version: Date.now(), rooms, messages: [], presence: [], profiles: [], voice: [], voiceWorkers: [] };
  }

  forumCopies(): ForumCopies {
    return { record: (discordId, zellousId, userId, threadId) => { this.writer.copied({ discordId, zellousId, userId, place: threadId, at: Date.now() }); }, removed: (discordId, threadId) => this.writer.isRemoved(discordId, threadId) };
  }

  budgetSamples(): ReturnType<AuthorBudget["samples"]> {
    return this.zellousBudget.samples();
  }

  private withinBudget(raw: { created_at?: unknown; pubkey?: unknown }, eventId: string, discordId: string, operation: string): boolean {
    if (Number(raw.created_at ?? 0) * 1000 < this.startedAt - 60000) return true;
    const author = String(raw.pubkey ?? "");
    const verdict = this.zellousBudget.take(author, eventId);
    if (verdict === "carried") return true;
    if (this.zellousBudget.tell(author)) {
      this.logger.warn("zellous message over its publish budget, not carried to discord", { author: author.slice(0, 8), verdict, channelId: discordId });
      this.writer.markFailed(eventId, author, discordId, operation);
    }
    return false;
  }

  listFollowsDiscord = false;

  async apply(event: CanonicalEvent): Promise<ApplyResult> {
    const room = event.payload.room as RoomRecord | undefined;
    if (this.listFollowsDiscord && room && event.operation.startsWith("room.") && /^[0-9]{17,20}$/.test(String(room.discordId ?? ""))) return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: true };
    if (room?.type === "category" && event.operation.startsWith("room.")) return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: true };
    if (room && event.operation.startsWith("room.") && this.listedChannels().some((entry) => entry.bridged === true && entry.id === room.zellousId)) return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: true };
    if (event.operation === "room.create" || event.operation === "room.upsert") {
      if (room) {
        const existing = (this.ww.channels.channels ?? []).find((channel) => channel.id === room.zellousId || channel.name === room.name);
        if (existing) await this.ww.channels.update(existing.id, roomToZellousChannel({ ...room, zellousId: existing.id }));
        else await this.ww.channels.create(room.name, room.type, room.categoryId ?? "general", { parentChannelId: room.parentId, ...roomToZellousChannel(room) });
      }
    } else if (event.operation === "room.rename") {
      if (room?.zellousId) await this.ww.channels.rename(room.zellousId, room.name);
    } else if (event.operation === "room.reorder" || event.operation === "room.reparent" || event.operation === "room.archive") {
      if (room?.zellousId) await this.ww.channels.update(room.zellousId, roomToZellousChannel(room));
    } else if (event.operation === "room.delete" || event.operation === "room.tombstone") {
      if (room?.zellousId) await this.ww.channels.remove(room.zellousId);
    } else if (event.operation === "message.create" || event.operation === "message.correction") {
      const message = event.payload.message as MessageRecord | undefined;
      if (message?.content) await this.writer.message(message, event.operation === "message.correction");
    } else if (event.operation === "message.delete") {
      const message = event.payload.message as MessageRecord | undefined;
      const bulk = event.payload.bulk as BulkRemoval | undefined;
      const thread = event.payload.thread as ThreadRemoval | undefined;
      if (thread) this.logger.info("discord thread deletion mirrored", { threadId: thread.threadId, removed: this.writer.threadRemoved(thread.threadId) });
      else if (bulk) this.logger.info("discord bulk deletion mirrored", { channelId: bulk.channelId, asked: bulk.ids.length, removed: this.writer.discordRemoved(bulk.ids) });
      else if (message?.discordId) this.writer.discordDeleted(message.discordId);
    } else if (event.operation === "message.reaction") {
      const reaction = event.payload.reaction as DiscordReaction | undefined;
      const cleared = event.payload.cleared as ReactionClear | undefined;
      await this.discordAuthors.settled();
      if (cleared) this.writer.reactionsCleared(cleared.discordId, cleared.emoji);
      else if (reaction) await this.writer.reaction(reaction);
    } else if (event.operation === "presence.update") {
      const presence = event.payload.presence as { userId?: string; status?: string; custom?: string } | undefined;
      if (presence?.status && /^[0-9]{17,20}$/.test(String(presence.userId))) this.writer.presence(String(presence.userId), presence.status, presence.custom ?? "");
    } else if (event.operation === "profile.update") {
      const profile = event.payload.profile as { name?: string; avatarUrl?: string; discordUserId?: string } | undefined;
      if (profile?.discordUserId && profile.name) this.writer.publishProfile(profile.discordUserId, profile.name, profile.avatarUrl ?? null);
      else if (profile?.name) await this.ww.chat.updateProfile(this.ww.auth.pubkey, { name: profile.name, picture: profile.avatarUrl ?? "" });
    }
    return { ok: true, sourceId: event.sourceId, version: event.version, suppressed: false };
  }

  async subscribe(handler: (event: CanonicalEvent) => Promise<void>): Promise<() => Promise<void>> {
    const attach = (target: Wireweave["channels"] | Wireweave["chat"] | Wireweave["presence"] | Wireweave["reactions"], name: string, make: (detail: WireDetail) => CanonicalEvent) => {
      const listener = async (event: { detail?: WireDetail }) => { await handler(make(event.detail ?? (event as WireDetail))); };
      target.addEventListener(name, listener);
      this.listeners.push(() => target.removeEventListener(name, listener));
    };
    attach(this.ww.channels, "updated", (detail) => this.roomEvent(detail, "room.upsert"));
    this.staffDeletions.start();
    const lanes = new InboundLanes(this.startedAt - 60000, (error) => { this.logger.warn("zellous message handling failed", { message: error instanceof Error ? error.message : String(error) }); }, (count, ms) => { this.logger.info("zellous message backlog handled", { count, ms }); });
    const receive = (event: Event): void => {
      const createdAt = Number(event.created_at ?? 0) * 1000;
      const channel = (event.tags ?? []).find((tag: string[]) => tag[0] === "e")?.[1] ?? "";
      lanes.push(createdAt, async () => { await handler(await this.messageEvent(event, "message.create")); }, channel);
    };
    const stopChat = this.watchChat(receive);
    const stopThreads = this.watchThreads(receive);
    attach(this.ww.presence, "updated", (detail) => this.sideEvent("presence.update", detail));
    const stopSide = this.writer.watch({
      reaction: (reaction, createdAt) => { if (!reaction.removed && !this.mapping.carries(reaction.channelId)) return; void (async () => { if (reaction.removed || await this.mayReact(reaction, createdAt)) await handler(this.reactionEvent(reaction, createdAt)); })().catch((error: unknown) => this.logger.warn("zellous reaction not bridged", { message: error instanceof Error ? error.message : String(error) })); },
      deletion: (link, eventId, createdAt) => {
        const message: MessageRecord = { messageId: "message-" + link.zellousId, discordId: link.discordIds[0], zellousEventId: link.zellousId, roomId: "room-" + link.channelId, author: { source: this.source, sourceUserId: link.authorPubkey, bridgePubkey: link.authorPubkey, displayName: link.name, avatarUrl: null }, content: link.text, createdAt: link.createdAt, editedAt: null, replyTo: null, mentions: [], attachments: [], reactions: [], previews: [], announcement: false, correctionOf: null, deleted: true, contentVersion: 2 };
        void handler(this.deletionEvent(message, eventId, createdAt)).catch((error: unknown) => this.logger.warn("zellous deletion not bridged", { message: error instanceof Error ? error.message : String(error) }));
      }
    });
    const stopVoice = this.watchVoicePresence(handler);
    return async () => {
      stopVoice();
      stopSide();
      stopChat();
      stopThreads();
      for (const remove of this.listeners) remove();
      this.listeners = [];
    };
  }

  async reportFailure(event: CanonicalEvent): Promise<void> {
    const message = event.payload.message as MessageRecord | undefined;
    if (message?.zellousEventId) this.writer.markFailed(message.zellousEventId, message.author.sourceUserId, String(message.roomId).replace("room-", ""), event.operation);
  }

  private reactionEvent(reaction: ZellousReaction, createdAt: number): CanonicalEvent {
    return createCanonicalEvent({ schemaVersion: 1, source: this.source, sourceId: reaction.eventId + (reaction.removed ? ":removed" : ""), operation: "message.reaction", version: createdAt, occurredAt: createdAt * 1000, actor: { source: this.source, sourceUserId: reaction.pubkey, bridgePubkey: reaction.pubkey, displayName: "zellous", avatarUrl: null }, room: null, payload: { reaction }, suppressionKey: null, tracing: [this.source] });
  }

  private deletionEvent(message: MessageRecord, eventId: string, createdAt: number): CanonicalEvent {
    return createCanonicalEvent({ schemaVersion: 1, source: this.source, sourceId: eventId + ":" + String(message.zellousEventId), operation: "message.delete", version: createdAt, occurredAt: createdAt * 1000, actor: message.author, room: null, payload: { message }, suppressionKey: null, tracing: [this.source] });
  }

  private voiceRooms(): VoiceRoomRef[] {
    return this.mapping.allRooms().filter((room) => room.type === "voice" && /^[0-9]{17,20}$/.test(String(room.discordId ?? "")) && room.name).map((room) => ({ roomId: zellousVoiceRoomId(this.serverId, room.name), channelName: room.name, discordId: String(room.discordId) }));
  }

  private voiceEvent(transition: PresenceTransition): CanonicalEvent {
    const userId = "zellous:" + transition.pubkey;
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: userId,
      operation: transition.kind === "join" ? "voice.join" : "voice.leave",
      version: Date.now(),
      occurredAt: Date.now(),
      actor: { source: this.source, sourceUserId: transition.pubkey, bridgePubkey: this.publicKey, displayName: transition.pubkey.slice(0, 8), avatarUrl: null },
      room: null,
      payload: { voice: { userId, guildId: this.config.discordGuildId, channelId: transition.kind === "join" ? transition.room.discordId : null, bot: false, muted: false, deafened: false, speaking: false } },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private watchVoicePresence(handler: (event: CanonicalEvent) => Promise<void>): () => void {
    const tracker = new VoicePresenceTracker();
    const timers: NodeJS.Timeout[] = [];
    const admission = new VoiceAdmission(this.presenceModeration, (transition) => { void handler(this.voiceEvent(transition)); }, (pubkey, channel, reason) => this.logger.info(reason ? "zellous voice presence not served" : "zellous voice presence served again", { author: pubkey.slice(0, 8), channel, reason }));
    this.admission = admission;
    const emit = (transition: PresenceTransition | null) => { if (transition) admission.apply(transition); };
    timers.push(setInterval(() => admission.sweep(), 500));
    const attach = (attempt: number) => {
      const rooms = this.voiceRooms();
      if (rooms.length === 0) {
        if (attempt < 12) timers.push(setTimeout(() => attach(attempt + 1), 10000));
        return;
      }
      const byDTag = new Map(rooms.map((room) => ["zellous-voice:" + room.roomId, room]));
      this.sidePool.subscribe("zdb-voice-" + this.serverId, [{ kinds: [30078], "#d": [...byDTag.keys()], since: Math.floor(Date.now() / 1000) - 60 }], (event: Event) => {
        const dTag = (event.tags ?? []).find((tag: string[]) => tag[0] === "d")?.[1];
        const room = byDTag.get(String(dTag));
        if (room) this.presenceFeed.publish(String(dTag), event);
        if (!room || !this.mapping.carries(String(room.discordId))) return;
        let data: { action?: string; ts?: number; bridge?: boolean } = {};
        try { data = JSON.parse(event.content); } catch { return; }
        if (data.bridge === true || String(event.pubkey) === voiceBridgePubkey(this.config)) return;
        const action = String(data.action ?? "");
        const ts = Number(data.ts ?? 0);
        if (action === "leave" || Date.now() - ts <= PRESENCE_LIVE_MS) this.presenceModeration.presence(String(event.pubkey), action, Number(event.created_at));
        emit(tracker.observe(room, String(event.pubkey), action, ts, Date.now()));
      });
      this.presenceFeed.cover([...byDTag.keys()]);
      this.logger.info("zellous voice presence watched", { rooms: rooms.length });
    };
    attach(0);
    timers.push(setInterval(() => { for (const transition of tracker.sweep(Date.now())) emit(transition); }, 10000));
    return () => { for (const timer of timers) { clearTimeout(timer); clearInterval(timer); } this.presenceFeed.cover([]); admission.clear(); };
  }

  async close(): Promise<void> {
    for (const remove of this.listeners) remove();
    this.listeners = [];
    this.names.close();
    this.textModeration.close();
    this.linkedBars.close();
    if (this.linkTimer) clearInterval(this.linkTimer);
    this.linkPool.destroy();
    this.presenceModeration.close();
    this.moderatorNicks.close();
    this.staffDeletions.close();
    this.secondLookup.close();
    this.nameRelays.disconnect();
    this.moderationRelays.disconnect();
    this.ww.pool.disconnect();
  }

  private roomEvent(detail: WireDetail, operation: "room.upsert"): CanonicalEvent {
    const channel = (detail.channels ?? [])[0];
    const room = channel ? mapZellousChannelToRoom(channel, this.serverId, this.config.discordGuildId) : null;
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: room?.zellousId ?? "channels",
      operation,
      version: Date.now(),
      occurredAt: Date.now(),
      actor: { source: this.source, sourceUserId: "bridge", bridgePubkey: this.publicKey, displayName: "bridge", avatarUrl: null },
      room: room ? { roomId: room.roomId, discordId: room.discordId, zellousId: room.zellousId, serverId: room.serverId, guildId: room.guildId, type: room.type, parentId: room.parentId, position: room.position, name: room.name, topic: room.topic } : null,
      payload: channel?.bridged === true ? { room, suppressed: true } : { room },
      suppressionKey: null,
      tracing: [this.source]
    });
  }

  private chatFilters(): Filter[] {
    const roots = [...rootChannelMap(this.serverId, this.mapping).keys()].sort();
    return [{ kinds: [42], "#e": roots, limit: 200 }];
  }

  private async messageEvent(detail: WireDetail, operation: "message.create"): Promise<CanonicalEvent> {
    const raw = detail.message ?? detail.list?.at(-1) ?? detail;
    const eventId = String(raw.id ?? "messages");
    const tags = (raw.tags ?? []) as string[][];
    const threads = this.threadRoots();
    const roots = rootChannelMap(this.serverId, this.mapping);
    for (const [root, thread] of threads) roots.set(root, thread.parentDiscordId);
    const target = resolveZellousMessage(tags, roots, String(raw.pubkey ?? ""));
    if (!target) return this.suppressedEvent(eventId, operation);
    if (this.echo.isZellous(eventId) || tags.some(function(tag) { return tag[0] === "t" && tag[1] === BRIDGE_TAG; })) return this.suppressedEvent(eventId, operation);
    if (await this.textModeration.barred(String(raw.pubkey ?? ""), "message")) return this.suppressedEvent(eventId, operation);
    await this.zellousRules.settled();
    if (this.zellousRules.refused(raw, target.discordId, "message")) return this.suppressedEvent(eventId, operation);
    const discordId = target.discordId;
    if (!this.mapping.carries(discordId)) return this.suppressedEvent(eventId, operation);
    if (!this.withinBudget(raw, eventId, discordId, operation)) return this.suppressedEvent(eventId, operation);
    const bridged = this.links.byZellous(eventId);
    const resolved = bridged ? { name: bridged.name, avatar: "" } : target.live ? await this.names.resolveProfile(String(raw.pubkey ?? "")) : { name: target.username, avatar: "" };
    const username = resolved.name;
    const zellousChannelId = "room-" + discordId;
    const room = this.mapping.getRoomByDiscordId(discordId);
    const createdAt = Number(raw.created_at ?? Math.floor(Date.now() / 1000)) * 1000;
    const sourceUserId = String(raw.pubkey ?? "");
    const message: MessageRecord = {
      messageId: "message-" + eventId,
      discordId: null,
      zellousEventId: eventId,
      roomId: "room-" + discordId,
      author: { source: this.source, sourceUserId, bridgePubkey: sourceUserId, displayName: username, avatarUrl: resolved.avatar || null },
      content: String(raw.content ?? ""),
      createdAt,
      editedAt: null,
      replyTo: tags.find((tag) => tag[0] === "e" && tag[3] === "reply")?.[1] ?? null,
      mentions: [],
      attachments: imetaAttachments(tags).map((item) => ({ url: item.url, mime: item.mime, size: item.size, name: item.name || null, width: null, height: null, durationMs: null })),
      reactions: [],
      previews: [],
      announcement: false,
      correctionOf: null,
      deleted: false,
      contentVersion: 1
    };
    if (!message.content && (message.attachments.length === 0 || createdAt < this.startedAt - 300000)) return this.suppressedEvent(eventId, operation);
    const thread = tags.filter((tag) => tag[0] === "e").map((tag) => threads.get(String(tag[1]))).find(Boolean);
    if (thread) {
      message.zellousThread = thread.threadId;
      message.content = "🧵 " + thread.name + ": " + message.content;
    }
    const parent = message.replyTo ? this.links.byZellous(message.replyTo) : null;
    message.mentionTags = mentionTagsOf(tags);
    message.mentions = [...new Set(message.mentionTags.map((tag) => tag.pubkey))];
    if (parent?.name && parent.text) message.replyContext = { name: parent.name, text: excerpt(parent.text) };
    const revision = editTarget(tags, Math.floor(createdAt / 1000));
    if (revision) message.editOf = revision.rootId;
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: eventId,
      operation: revision ? "message.correction" : operation,
      version: Math.floor(createdAt / 1000),
      occurredAt: createdAt,
      actor: message.author,
      room: { roomId: message.roomId, discordId, zellousId: zellousChannelId, serverId: this.serverId, guildId: this.config.discordGuildId, type: "text", parentId: room?.parentId ?? null, position: room?.position ?? 0, name: room?.name ?? "channel", topic: room?.topic ?? null },
      payload: { message },
      suppressionKey: eventId,
      tracing: [this.source]
    });
  }

  private threadRoots(): Map<string, ZellousThread> {
    const textParent = (discordId: string): boolean => ["text", "announcement"].includes(String(this.mapping.carriedByDiscordId(discordId)?.type ?? ""));
    return zellousThreadRoots(this.serverId, (this.ww.channels.channels ?? []) as ThreadCandidate[], textParent, (id) => Boolean(this.mapping.getRoomByZellousId(id)?.discordId));
  }

  private watchChat(push: (event: Event) => void): () => void {
    const id = "zdb-chat-" + this.serverId;
    let watched = "";
    const refresh = (): void => {
      const filters = this.chatFilters();
      const key = JSON.stringify(filters);
      if (key === watched) return;
      if (watched !== "") this.sidePool.unsubscribe?.(id);
      watched = key;
      this.sidePool.subscribe(id, filters, push);
    };
    this.ww.channels.addEventListener("updated", refresh);
    const timer = setInterval(refresh, 10000);
    timer.unref?.();
    refresh();
    return () => { clearInterval(timer); this.ww.channels.removeEventListener("updated", refresh); this.sidePool.unsubscribe?.(id); };
  }

  private watchThreads(push: (event: Event) => void): () => void {
    const id = "zdb-zthreads-" + this.serverId;
    const since = Math.floor(this.startedAt / 1000) - 900;
    let watched = "";
    const refresh = (): void => {
      const roots = [...this.threadRoots().keys()].sort();
      const key = roots.join();
      if (key === watched) return;
      watched = key;
      this.sidePool.unsubscribe?.(id);
      if (roots.length > 0) this.sidePool.subscribe(id, [{ kinds: [42], "#e": roots, since }], push);
    };
    this.ww.channels.addEventListener("updated", refresh);
    const timer = setInterval(refresh, 15000);
    timer.unref?.();
    refresh();
    return () => { clearInterval(timer); this.ww.channels.removeEventListener("updated", refresh); this.sidePool.unsubscribe?.(id); };
  }

  private suppressedEvent(eventId: string, operation: "message.create"): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: eventId,
      operation,
      version: 1,
      occurredAt: Date.now(),
      actor: { source: this.source, sourceUserId: "bridge", bridgePubkey: this.publicKey, displayName: "bridge", avatarUrl: null },
      room: null,
      payload: { suppressed: true },
      suppressionKey: eventId,
      tracing: [this.source]
    });
  }

  private sideEvent(operation: "presence.update" | "message.reaction", detail: WireDetail): CanonicalEvent {
    return createCanonicalEvent({
      schemaVersion: 1,
      source: this.source,
      sourceId: String(detail?.pubkey ?? detail?.targetId ?? operation),
      operation,
      version: Date.now(),
      occurredAt: Date.now(),
      actor: { source: this.source, sourceUserId: "bridge", bridgePubkey: this.publicKey, displayName: "bridge", avatarUrl: null },
      room: null,
      payload: { detail },
      suppressionKey: null,
      tracing: [this.source]
    });
  }
}
