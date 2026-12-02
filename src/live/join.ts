import { LIVE_PAGES_URL } from "../config.js";

export function zellousJoinLink(serverId: string): string {
  return LIVE_PAGES_URL + "nostr-chat/?room=" + encodeURIComponent(serverId);
}
