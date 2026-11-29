import type { Config } from "../config.js";
import type { GatewayMessageLike } from "../mappers.js";

export interface DiscordProfile {
  name: string;
  avatarUrl: string;
}

export type { DiscordMemberBody };

export interface ProfileHint {
  username?: string | null;
  globalName?: string | null;
  userAvatar?: string | null;
  memberKnown?: boolean;
  nick?: string | null;
  guildAvatar?: string | null;
}

interface DiscordMemberBody {
  nick?: string | null;
  avatar?: string | null;
  user?: { id?: string; username?: string; global_name?: string | null; avatar?: string | null };
}

const CDN = "https://cdn.discordapp.com";
const TTL_MS = 5 * 60 * 1000;

function extension(hash: string): string {
  return hash.startsWith("a_") ? "gif" : "png";
}

export function serverDisplayName(input: { id: string; nick?: string | null; globalName?: string | null; username?: string | null }): string {
  return String(input.nick || input.globalName || input.username || input.id);
}

export function serverAvatarUrl(input: { guildId: string; userId: string; guildAvatar?: string | null; userAvatar?: string | null }): string {
  if (input.guildAvatar) return CDN + "/guilds/" + input.guildId + "/users/" + input.userId + "/avatars/" + input.guildAvatar + "." + extension(input.guildAvatar) + "?size=128";
  if (input.userAvatar) return CDN + "/avatars/" + input.userId + "/" + input.userAvatar + "." + extension(input.userAvatar) + "?size=128";
  return CDN + "/embed/avatars/" + String((BigInt(input.userId) >> 22n) % 6n) + ".png";
}

export function profileFromParts(guildId: string, userId: string, hint: ProfileHint): DiscordProfile {
  return {
    name: serverDisplayName({ id: userId, nick: hint.nick, globalName: hint.globalName, username: hint.username }),
    avatarUrl: serverAvatarUrl({ guildId, userId, guildAvatar: hint.guildAvatar, userAvatar: hint.userAvatar })
  };
}

export function hintFromGatewayMessage(message: GatewayMessageLike): ProfileHint {
  const member = message.member;
  return {
    username: message.author?.username ?? null,
    globalName: message.author?.globalName ?? message.author?.global_name ?? null,
    userAvatar: message.author?.avatar ?? null,
    memberKnown: Boolean(member),
    nick: member?.nickname ?? member?.nick ?? null,
    guildAvatar: member?.avatar ?? null
  };
}

export function hintFromMember(body: DiscordMemberBody): ProfileHint {
  return { username: body.user?.username ?? null, globalName: body.user?.global_name ?? null, userAvatar: body.user?.avatar ?? null, memberKnown: true, nick: body.nick ?? null, guildAvatar: body.avatar ?? null };
}

export class ProfileResolver {
  private readonly cache = new Map<string, { profile: DiscordProfile; at: number }>();

  constructor(private readonly config: Config, private readonly fetchMember: (userId: string) => Promise<DiscordMemberBody | null>, private readonly now: () => number = Date.now) {}

  known(userId: string): boolean {
    return this.cache.has(userId);
  }

  remember(userId: string, hint: ProfileHint): DiscordProfile {
    const profile = profileFromParts(this.config.discordGuildId, userId, hint);
    this.cache.set(userId, { profile, at: this.now() });
    return profile;
  }

  forget(userId: string): void {
    this.cache.delete(userId);
  }

  async resolve(userId: string, hint: ProfileHint = {}): Promise<DiscordProfile> {
    if (hint.memberKnown) return this.remember(userId, hint);
    const cached = this.cache.get(userId);
    if (cached && this.now() - cached.at < TTL_MS) return cached.profile;
    const member = await this.fetchMember(userId);
    if (member?.user) return this.remember(userId, hintFromMember(member));
    return cached ? cached.profile : profileFromParts(this.config.discordGuildId, userId, hint);
  }
}
