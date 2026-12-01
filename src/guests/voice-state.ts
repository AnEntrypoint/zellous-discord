import type { Guest } from "./engine.js";

export interface VoiceStateLike {
  id?: string | null;
  channelId?: string | null;
  selfMute?: boolean | null;
  selfDeaf?: boolean | null;
  serverMute?: boolean | null;
  serverDeaf?: boolean | null;
  member?: { nickname?: string | null; avatar?: string | null; user?: { id?: string | null; bot?: boolean | null; username?: string | null; globalName?: string | null; avatar?: string | null } | null } | null;
}

export interface GuestVoiceStateOut {
  userId: string;
  channelId: string | null;
  selfMute: boolean;
  selfDeaf: boolean;
  hint: { username: string | null; globalName: string | null; userAvatar: string | null; memberKnown: boolean; nick: string | null; guildAvatar: string | null };
}

export function guestVoiceState(next: VoiceStateLike | null, previous: VoiceStateLike | null): GuestVoiceStateOut | null {
  const state = next ?? previous;
  const member = state?.member;
  const userId = String(state?.id ?? member?.user?.id ?? "");
  if (!state || !userId || member?.user?.bot) return null;
  return {
    userId,
    channelId: next?.channelId ?? null,
    selfMute: Boolean(next?.selfMute || next?.serverMute),
    selfDeaf: Boolean(next?.selfDeaf || next?.serverDeaf),
    hint: { username: member?.user?.username ?? null, globalName: member?.user?.globalName ?? null, userAvatar: member?.user?.avatar ?? null, memberKnown: Boolean(member), nick: member?.nickname ?? null, guildAvatar: member?.avatar ?? null }
  };
}

export interface GuestSink {
  join(channelId: string, info: { id: string; name: string; avatar: string; selfMute: boolean; selfDeaf: boolean }): void;
  leave(userId: string): void;
}

export function guestVoiceHandler(guests: GuestSink, profile: (userId: string, hint: GuestVoiceStateOut["hint"]) => { name: string; avatarUrl: string }): (state: GuestVoiceStateOut) => void {
  return (state) => {
    if (!state.channelId) { guests.leave(state.userId); return; }
    const resolved = profile(state.userId, state.hint);
    guests.join(state.channelId, { id: state.userId, name: resolved.name, avatar: resolved.avatarUrl, selfMute: state.selfMute, selfDeaf: state.selfDeaf });
  };
}

export type { Guest };
