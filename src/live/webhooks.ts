export interface WebhookRest {
  (method: string, path: string, body?: unknown): Promise<unknown>;
}

export interface WebhookLog {
  info(message: string, detail?: Record<string, unknown>): void;
  warn(message: string, detail?: Record<string, unknown>): void;
}

interface Hook {
  id: string;
  token: string;
}

export interface WebhookPost {
  username: string;
  avatarUrl: string;
  content: string;
  mentionUsers?: string[];
  threadId?: string;
}

export function webhookUsername(name: string): string | null {
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  if (cleaned.length < 1) return null;
  const split = cleaned.replace(/(dis)(cord)/gi, "$1-$2").replace(/(cl)(yde)/gi, "$1-$2");
  return (/^(everyone|here)$/i.test(split) ? split + " (Zellous)" : split).slice(0, 80);
}

export class WebhookSender {
  private readonly hooks = new Map<string, Hook>();
  private readonly blockedUntil = new Map<string, number>();
  private botId: string | null = null;
  sent = 0;
  fallbacks = 0;
  failures = 0;
  lastError: string | null = null;

  constructor(private readonly rest: WebhookRest, private readonly log: WebhookLog, private readonly now: () => number = Date.now, private readonly blockMs: number = 600000) {}

  ownsWebhook(id: string | undefined | null): boolean {
    if (!id) return false;
    for (const hook of this.hooks.values()) if (hook.id === id) return true;
    return false;
  }

  private async me(): Promise<string> {
    if (!this.botId) this.botId = String(((await this.rest("GET", "/users/@me")) as { id?: string }).id ?? "");
    return this.botId;
  }

  private async hookFor(channelId: string): Promise<Hook> {
    const cached = this.hooks.get(channelId);
    if (cached) return cached;
    const bot = await this.me();
    const list = (await this.rest("GET", "/channels/" + channelId + "/webhooks")) as Array<{ id: string; token?: string; user?: { id?: string }; application_id?: string | null; name?: string }>;
    const mine = (Array.isArray(list) ? list : []).find((hook) => hook.token && (hook.user?.id === bot || hook.application_id === bot) && hook.name === "Zellous bridge");
    if (mine?.token) { const hook = { id: mine.id, token: mine.token }; this.hooks.set(channelId, hook); return hook; }
    const created = (await this.rest("POST", "/channels/" + channelId + "/webhooks", { name: "Zellous bridge" })) as { id: string; token?: string };
    if (!created?.id || !created.token) throw new Error("webhook create returned no token");
    const hook = { id: created.id, token: created.token };
    this.hooks.set(channelId, hook);
    return hook;
  }

  async post(channelId: string, post: WebhookPost): Promise<string | null> {
    if ((this.blockedUntil.get(channelId) ?? 0) > this.now()) { this.fallbacks += 1; return null; }
    const username = webhookUsername(post.username);
    if (!username) { this.fallbacks += 1; return null; }
    try {
      const hook = await this.hookFor(channelId);
      const body: Record<string, unknown> = { content: post.content, username, allowed_mentions: { parse: [], ...(post.mentionUsers?.length ? { users: post.mentionUsers } : {}) } };
      if (post.avatarUrl) body.avatar_url = post.avatarUrl;
      const created = (await this.rest("POST", "/webhooks/" + hook.id + "/" + hook.token + "?wait=true" + (post.threadId ? "&thread_id=" + post.threadId : ""), body)) as { id?: string } | null;
      this.sent += 1;
      return created?.id ? String(created.id) : "";
    } catch (error) {
      this.failures += 1;
      this.fallbacks += 1;
      if (/status 400\b/.test(error instanceof Error ? error.message : "")) {
        this.lastError = "Discord rejected one webhook message (status 400)";
        this.log.warn("webhook message rejected, this one posts as the bot with a [name] prefix", { error: this.lastError });
        return null;
      }
      this.hooks.delete(channelId);
      this.blockedUntil.set(channelId, this.now() + this.blockMs);
      if (this.fallbacks === 1 || this.failures % 20 === 1) this.log.warn("degraded prefix mode: Zellous messages post as the bot with a [name] prefix; grant Manage Webhooks to restore names and avatars", { channels: this.blockedUntil.size });
      this.lastError = (error instanceof Error ? error.message : String(error)).replace(/[0-9]{17,20}/g, "<id>").replace(/\/[A-Za-z0-9_-]{40,}/g, "/<token>").slice(0, 120);
      this.log.warn("webhook post failed, falling back to the prefix post", { error: this.lastError });
      return null;
    }
  }

  mode(): { mode: "webhook" | "degraded-prefix"; hint: string | null; blockedChannels: number } {
    const blocked = [...this.blockedUntil.values()].filter((until) => until > this.now()).length;
    return blocked === 0 ? { mode: "webhook", hint: null, blockedChannels: 0 } : { mode: "degraded-prefix", hint: "grant the bot Manage Webhooks in the affected channels", blockedChannels: blocked };
  }

  async edit(channelId: string, messageId: string, content: string, mentionUsers: string[] = [], threadId?: string): Promise<boolean> {
    try {
      const hook = await this.hookFor(channelId);
      await this.rest("PATCH", "/webhooks/" + hook.id + "/" + hook.token + "/messages/" + messageId + (threadId ? "?thread_id=" + threadId : ""), { content, allowed_mentions: { parse: [], ...(mentionUsers.length ? { users: mentionUsers } : {}) } });
      return true;
    } catch {
      return false;
    }
  }

  async remove(channelId: string, messageId: string, threadId?: string): Promise<boolean> {
    try {
      const hook = await this.hookFor(channelId);
      await this.rest("DELETE", "/webhooks/" + hook.id + "/" + hook.token + "/messages/" + messageId + (threadId ? "?thread_id=" + threadId : ""));
      return true;
    } catch {
      return false;
    }
  }

  samples(): Array<{ name: string; value: number; kind: "counter" | "gauge" }> {
    return [
      { name: "webhook.sent", value: this.sent, kind: "counter" },
      { name: "webhook.fallbacks", value: this.fallbacks, kind: "counter" },
      { name: "webhook.failures", value: this.failures, kind: "counter" },
      { name: "webhook.channels", value: this.hooks.size, kind: "gauge" }
    ];
  }
}
