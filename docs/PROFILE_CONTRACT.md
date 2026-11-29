# PROFILE_CONTRACT.md

What the bridge publishes for each Discord author and what the Zellous client must render (spec stage 9).

## Resolution (bridge side)

Display name: guild nickname, else global display name, else username (else the user id).
Avatar: guild avatar, else user avatar, else the Discord default avatar.

Avatar URLs are https://cdn.discordapp.com/guilds/{guildId}/users/{userId}/avatars/{hash}.png?size=128 for a guild avatar, https://cdn.discordapp.com/avatars/{userId}/{hash}.png?size=128 for a user avatar and https://cdn.discordapp.com/embed/avatars/{0-5}.png for the default; a hash starting a_ ends .gif.

Source of truth per message: the gateway message member (nickname, guild avatar) when present, otherwise GET /guilds/{guildId}/members/{userId}, cached five minutes; if that fails the global name and user avatar are used. Forum posts and replies resolve the same way. A guildMemberUpdate for a user the bridge has already mirrored republishes that user's profile at once; otherwise the next message from the user refreshes it.

## Nostr events

Each Discord author has a derived key (the pubkey on every kind 42, kind 11 and kind 1111 the bridge publishes for them). The bridge publishes for that pubkey:

- kind 0, content {"name": <display name>, "display_name": <display name>, "picture": <https avatar URL>}. Replaceable; republished when name or picture changes and at least every 30 minutes.
- kind 42, kind 11 and kind 1111 (forum) tagged ["t","zdb-bridge"], ["zdb-name", <display name, at most 64 characters>], ["zdb-avatar", <https avatar URL>] (omitted when there is no https avatar) and the legacy ["t","zdb-user:" + encodeURIComponent(<display name>)]. These match wireweave 9608f42 (chat.js _noteBridgeIdentity), which also lets them win over a later kind 0.

## What zellous must render

1. The author name of a bridged message: the attribution tag when present, else kind 0 display_name, else name. Never the pubkey prefix.
2. The avatar of a bridged message: kind 0 picture for the message's pubkey, as an img whose src is that URL exactly. When the kind 0 changes the rendered name and avatar change for already-shown messages from that pubkey without a reload.
3. A message whose author has no picture keeps the client's own placeholder.
4. The witness (npm run profile:witness) finds the posted marker's row in channel warez-and-wonders and requires the display name in the row text and an img inside the row whose src equals the Discord CDN URL; if the client proxies or rewrites avatar URLs, tell the bridge so the witness can compare the rewritten form.

## Witnessed live (2026-11-29, client on wireweave 9608f42)

npm run profile:witness passed 3 cases against the live client: the bot (server nickname 247420, user avatar), a member with a server nickname and a guild avatar (nickname and guild avatar URL), and a member with neither (global name and user avatar). The client renders the avatar as the CSS value --ds-g3-av-color url(...) on .ds-g3-av and shows the name and avatar only on the first row of a run of messages by one author (class ds-g3-cont marks continuation rows); the witness reads the first row of the run.
