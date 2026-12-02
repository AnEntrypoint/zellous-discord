import { SimplePool } from "nostr-tools";
import { friendlyGuestName } from "../../dist/live/names.js";
import { useWebSocketImplementation } from "nostr-tools/pool";

import { dtag } from "../../dist/nostr.js";

function clean(value) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim().slice(0, 64) : "";
}

export function chooseExpectedName(events, pubkey, serverId) {
  const nickD = dtag("nick", serverId);
  let nick = null;
  let profile = null;
  for (const event of events) {
    if (event.pubkey !== pubkey) continue;
    let body;
    try { body = JSON.parse(event.content); } catch { continue; }
    if (!body || typeof body !== "object") continue;
    if (event.kind === 0 && (!profile || event.created_at > profile.at)) profile = { at: event.created_at, name: clean(body.name), displayName: clean(body.display_name), username: clean(body.username) };
    const d = (event.tags ?? []).find(function(tag) { return tag[0] === "d"; })?.[1];
    if (event.kind === 30078 && d === nickD && (!nick || event.created_at > nick.at)) nick = { at: event.created_at, value: clean(body.nick) };
  }
  return (nick?.value || profile?.name || profile?.displayName || profile?.username || "") || friendlyGuestName(pubkey);
}

export async function lookupExpectedName(config, serverId, pubkey) {
  useWebSocketImplementation(globalThis.WebSocket);
  const pool = new SimplePool();
  try {
    const events = await pool.querySync(config.nostrRelays, { kinds: [0], authors: [pubkey] }, { maxWait: 8000 });
    const nicks = await pool.querySync(config.nostrRelays, { kinds: [30078], authors: [pubkey], "#d": [dtag("nick", serverId)] }, { maxWait: 8000 });
    return chooseExpectedName([...events, ...nicks], pubkey, serverId);
  } finally { pool.destroy(); }
}
