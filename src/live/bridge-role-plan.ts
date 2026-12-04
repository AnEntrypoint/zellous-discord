import { verifyEvent, type Event } from "nostr-tools";
import { npubEncode } from "nostr-tools/nip19";
import { policy, type PolicyStateLike } from "wireweave";
import { BRIDGE_ROLE, MEMBER_PREFIX, screeningOf, standingOf, type VoiceScreening } from "./bridge-role.js";

export const MOVES_TO_ROLE_KEY = ["voice limits", "Discord guest rosters", "speaking marks", "the mirrored channel list, at the next list publication"];
export const STAYS_WITH_OWNER_KEY = ["the Discover listing and the owner channel list", "the cleanup, reconcile and marker tools", "presence status and failure reactions", "a deletion of a Zellous message made by a Discord moderator"];
const VOICE_BITS = ["voice-join", "voice-speak"];
const STATE_BITS = ["publish-bridge-state", "bridge-channels"];

export interface PlanInput {
  events: Event[];
  serverId: string;
  statePubkey: string;
  voicePubkey: string;
  voiceRooms: Array<{ name: string; channelId: string }>;
  ownerKeyPresent: boolean;
  now?: number;
}

export interface Refusal {
  key: "state publishing" | "voice";
  permission: string;
  room: string | null;
  reason: string;
}

export interface KeyPlan {
  npub: string;
  publicKey: string;
  standingNow: string;
  rolesReplaced: string[];
  gains: string[];
  loses: string[];
}

export interface RolePlan {
  statePublishing: KeyPlan;
  voice: KeyPlan;
  signerNow: "role" | "owner" | "none";
  signerAfter: "role" | "owner" | "none";
  moves: string[];
  stays: string[];
  refusedNow: Refusal[];
  refusedAfter: Refusal[];
  screeningNow: VoiceScreening;
  screeningAfter: VoiceScreening;
}

function assignment(serverId: string, pubkey: string, at: number): Event {
  const owner = serverId.split(":")[0];
  return { id: "plan-" + pubkey, pubkey: owner, sig: "", kind: policy.POLICY_KIND, created_at: at, tags: [["d", MEMBER_PREFIX + serverId + ":" + pubkey], ["s", serverId]], content: JSON.stringify({ roles: [BRIDGE_ROLE] }) };
}

function stateFrom(input: PlanInput, extra: Event[]): PolicyStateLike {
  const planned = new Set<unknown>(extra);
  const now = input.now ?? Date.now();
  return policy.resolve({ events: [...input.events, ...extra], server: input.serverId, now, verify: (event: Event) => planned.has(event) || verifyEvent(event) });
}

function allowed(state: PolicyStateLike, subject: string, permission: string, channel: string | null): { allow: boolean; reason: string } {
  return policy.decide({ state, subject, permission, channel });
}

function refusals(state: PolicyStateLike, input: PlanInput): Refusal[] {
  const found: Refusal[] = [];
  for (const permission of STATE_BITS) {
    const may = permission === "publish-bridge-state" ? policy.mayPublishBridgeState(state, input.statePubkey) : policy.mayPublishBridgeChannels(state, input.statePubkey);
    if (!may) found.push({ key: "state publishing", permission, room: null, reason: state.banned.has(input.statePubkey) ? "banned" : "no-permission" });
  }
  for (const room of input.voiceRooms) for (const permission of VOICE_BITS) {
    const verdict = allowed(state, input.voicePubkey, permission, room.channelId);
    if (!verdict.allow) found.push({ key: "voice", permission, room: room.name, reason: verdict.reason });
  }
  return found;
}

function keyPlan(before: PolicyStateLike, after: PolicyStateLike, input: PlanInput, pubkey: string): KeyPlan {
  const can = (state: PolicyStateLike): string[] => policy.BITS.filter((permission: string) => allowed(state, pubkey, permission, null).allow);
  const had = can(before);
  const has = can(after);
  return {
    npub: npubEncode(pubkey),
    publicKey: pubkey,
    standingNow: standingOf(before, pubkey, []).standing,
    rolesReplaced: (before.members.get(pubkey) ?? []).filter((role: string) => role !== BRIDGE_ROLE),
    gains: has.filter((permission) => !had.includes(permission)),
    loses: had.filter((permission) => !has.includes(permission))
  };
}

export function planBridgeRole(input: PlanInput): RolePlan {
  const at = Math.floor((input.now ?? Date.now()) / 1000) + 1;
  const before = stateFrom(input, []);
  const after = stateFrom(input, [assignment(input.serverId, input.statePubkey, at), assignment(input.serverId, input.voicePubkey, at)]);
  const signer = (state: PolicyStateLike): "role" | "owner" | "none" => (state.members.get(input.statePubkey) ?? []).includes(BRIDGE_ROLE) && policy.mayPublishBridgeState(state, input.statePubkey) ? "role" : input.ownerKeyPresent ? "owner" : "none";
  const signerNow = signer(before);
  const signerAfter = signer(after);
  return {
    statePublishing: keyPlan(before, after, input, input.statePubkey),
    voice: keyPlan(before, after, input, input.voicePubkey),
    signerNow,
    signerAfter,
    moves: signerAfter === "role" && signerNow !== "role" ? MOVES_TO_ROLE_KEY : [],
    stays: STAYS_WITH_OWNER_KEY,
    refusedNow: refusals(before, input),
    refusedAfter: refusals(after, input),
    screeningNow: screeningOf(before, input.voicePubkey),
    screeningAfter: screeningOf(after, input.voicePubkey)
  };
}

export function renderPlan(plan: RolePlan): string {
  const list = (items: string[]): string => items.length ? items.join(", ") : "nothing";
  const refused = (items: Refusal[]): string => items.length ? items.map((item) => item.key + " key: " + item.permission + (item.room ? " in " + item.room : "") + " (" + item.reason + ")").join("; ") : "nothing";
  const key = (label: string, item: KeyPlan): string => label + ": " + item.npub + "\n  standing now: " + item.standingNow + "\n  gains: " + list(item.gains) + "\n  loses: " + list(item.loses) + (item.rolesReplaced.length ? "\n  roles the assignment replaces: " + item.rolesReplaced.join(", ") : "");
  return [
    "Dry run: nothing is published and the owner key signs nothing.",
    key("state publishing key", plan.statePublishing),
    key("voice key", plan.voice),
    "signer: " + plan.signerNow + " now, " + plan.signerAfter + " after",
    "moves to the role key: " + list(plan.moves),
    "stays with the owner key: " + list(plan.stays),
    "refused now: " + refused(plan.refusedNow),
    "refused after: " + refused(plan.refusedAfter),
    "voice screening: " + plan.screeningNow + " now, " + plan.screeningAfter + " after",
    plan.signerAfter === plan.signerNow && plan.signerNow === "role" ? "Nothing to do: the role key already signs." : "To do it: Zellous, as the server owner, right-click the server icon, Bridge keys, paste each npub above, Give the Bridge role."
  ].join("\n");
}
