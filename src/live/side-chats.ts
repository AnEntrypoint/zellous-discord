export interface Overwrite { id: string; type: number; allow: string; deny: string }
export interface SideChatChannel { id: string; type: number; permission_overwrites?: Overwrite[] }
export interface GuildRole { id: string; permissions: string }
export interface BotMember { userId: string; roles: string[] }

export const VOICE_CHAT_TYPES = new Set([2, 13]);
export const CHAT_CHANNEL_TYPES = new Set([0, 5, 2, 13]);

const ADMINISTRATOR = 1n << 3n;
const NEEDED: Array<[string, bigint]> = [["VIEW_CHANNEL", 1n << 10n], ["CONNECT", 1n << 20n], ["SEND_MESSAGES", 1n << 11n], ["READ_MESSAGE_HISTORY", 1n << 16n]];
const FOR_FULL_FIDELITY: Array<[string, bigint]> = [["ADD_REACTIONS", 1n << 6n], ["MANAGE_WEBHOOKS", 1n << 29n]];

export function permissionsIn(guildId: string, roles: GuildRole[], member: BotMember, channel: SideChatChannel): bigint {
  const held = new Set([guildId, ...member.roles]);
  let bits = roles.filter((role) => held.has(role.id)).reduce((sum, role) => sum | BigInt(role.permissions), 0n);
  if (bits & ADMINISTRATOR) return ~0n;
  const overwrites = channel.permission_overwrites ?? [];
  const apply = (list: Overwrite[]): void => {
    const deny = list.reduce((sum, entry) => sum | BigInt(entry.deny), 0n);
    const allow = list.reduce((sum, entry) => sum | BigInt(entry.allow), 0n);
    bits = (bits & ~deny) | allow;
  };
  apply(overwrites.filter((entry) => entry.type === 0 && entry.id === guildId));
  apply(overwrites.filter((entry) => entry.type === 0 && entry.id !== guildId && held.has(entry.id)));
  apply(overwrites.filter((entry) => entry.type === 1 && entry.id === member.userId));
  return bits;
}

export interface SideChatReport {
  voiceChannels: number;
  carried: number;
  cannotCarry: Array<{ channelId: string; missing: string[] }>;
  reduced: Array<{ channelId: string; missing: string[] }>;
}

export function sideChatReport(guildId: string, roles: GuildRole[], member: BotMember, channels: SideChatChannel[], carries: (channelId: string) => boolean): SideChatReport {
  const voice = channels.filter((channel) => VOICE_CHAT_TYPES.has(channel.type));
  const carried = voice.filter((channel) => carries(channel.id));
  const lacking = (wanted: Array<[string, bigint]>) => carried.map((channel) => {
    const bits = permissionsIn(guildId, roles, member, channel);
    return { channelId: channel.id, missing: wanted.filter(([, flag]) => (bits & flag) !== flag).map(([name]) => name) };
  }).filter((item) => item.missing.length > 0);
  return { voiceChannels: voice.length, carried: carried.length, cannotCarry: lacking(NEEDED), reduced: lacking(FOR_FULL_FIDELITY) };
}
