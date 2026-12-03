import { finalizeEvent, type Event } from "nostr-tools/pure";
import type { Guest } from "./engine.js";

export const GUESTS_KIND = 30078;
export const GUEST_EDGE_KIND = 20043;
export const GUESTS_HEARTBEAT_MS = 45000;
export const GUESTS_EMPTY_HEARTBEAT_MS = 600000;
export const MAX_GUESTS = 99;
export const EDGE_MAX_PER_SEC = 5;
export const EDGE_EXPIRY_S = 10;
export const MAX_GUEST_NAME = 64;

export function guestsDtag(roomId: string): string {
  return "zellous-voice-guests:" + roomId;
}

export function cleanGuestName(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_GUEST_NAME);
  return cleaned === "" ? "Discord user" : cleaned;
}

export function normalizeGuest(guest: Guest): Guest | null {
  if (!/^[0-9]{1,25}$/.test(guest.id)) return null;
  return {
    id: guest.id,
    name: cleanGuestName(guest.name),
    avatar: /^https:\/\//i.test(guest.avatar) ? guest.avatar : "",
    selfMute: guest.selfMute === true,
    selfDeaf: guest.selfDeaf === true,
    since: Number.isInteger(guest.since) && guest.since > 0 ? guest.since : 0
  };
}

export function guestsContent(guests: Guest[], ts: number): string {
  const seen = new Set<string>();
  const list: Guest[] = [];
  for (const guest of guests) {
    const normal = normalizeGuest(guest);
    if (!normal || seen.has(normal.id)) continue;
    seen.add(normal.id);
    list.push(normal);
    if (list.length >= MAX_GUESTS) break;
  }
  return JSON.stringify({ v: 1, ts, guests: list });
}

export function rosterEvent(secretKey: Uint8Array, serverId: string, roomId: string, guests: Guest[], createdAt: number, ts: number): Event {
  return finalizeEvent({ kind: GUESTS_KIND, created_at: createdAt, tags: [["d", guestsDtag(roomId)], ["s", serverId]], content: guestsContent(guests, ts) }, secretKey);
}

export function edgeEvent(secretKey: Uint8Array, roomId: string, userId: string, speaking: boolean, ms: number): Event {
  return finalizeEvent({ kind: GUEST_EDGE_KIND, created_at: Math.floor(ms / 1000), tags: [["r", roomId], ["u", userId], ["s", speaking ? "1" : "0"], ["ms", String(Math.floor(ms))], ["expiration", String(Math.floor(ms / 1000) + EDGE_EXPIRY_S)]], content: "" }, secretKey);
}
