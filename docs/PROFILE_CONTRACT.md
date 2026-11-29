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

## Witnessed live (2026-11-29, client on wireweave 2096f21)

npm run profile:witness passes 7 cases against the live page, each compared with Discord REST (GET /guilds/{guild}/members) and with the production profile resolver (ProfileResolver with the REST lookup): the bot (server nickname, user avatar), and one real member for each of nickname plus guild avatar, nickname only, guild avatar only (name falls back to the global name, else the username), no nickname and no guild avatar (global name and user avatar), username only (no global name) and default avatar (no user avatar; the avatar is Discord's embed/avatars/N.png). Before publishing, assertCaseShape checks that the REST fields really are that case (for example a nickname-only member has a nick and no guild avatar hash), so a case cannot pass by picking the wrong member. The member messages are published through the bridge's own tag builder (bridgedMessageEvent) under each member's derived key, because a person's real Gateway message cannot be produced by the witness; the bot case goes through the full Gateway path (see tag:witness). The DOM check reads the first row of the message run: the name in the header text and the avatar in the --ds-g3-av-color url(). Evidence per case (Discord user id, which REST fields were present, expected name and avatar, the observed row text, avatar matched, production resolver matched) is written to scratch/zellous-discord/profile-witness-evidence.json at mode 600 and the member ids were: nickname-and-guild-avatar 255900534702211072, nickname-only 114761022274928641, guild-avatar-only 521164644941955092, no-nickname-no-guild-avatar 92053899489312768, username-only 237616278502637570, default-avatar 143594053986942976.
