# OPERATOR_RUNBOOK.md

This runbook is for the operator who supplies the remaining credentials and for the dispatcher that resumes the final window. It contains no secret values.

## 1. Exact voice-token pool shape

DISCORD_TOKEN is the single control-plane bot token. DISCORD_VOICE_TOKENS is a separate comma-separated pool of voice bot tokens. One token is the normal case:

DISCORD_VOICE_TOKENS=bot-token

More tokens are an option, comma separated.

Use no spaces, no quotes, no trailing comma and no numbered DISCORD_VOICE_TOKEN_1 variables. Each entry must be one token for one distinct Discord application and bot user. One entry is enough for the live voice path; N entries let N voice channels be bridged at once. The service binds one Discord voice connection per token, shares it between every human in that channel and queues a further channel when the pool is exhausted.

One bot token authenticates one bot user, and a guild voice state is singular per user, so one bot user can sit in only one voice channel of the guild. The bot carries a mix of everyone in its channel; that is the design (AGENTS.md).

## 2. Per-bot permissions

Install every voice bot in guild 367741339393327104 with VIEW_CHANNEL, CONNECT, SPEAK and REQUEST_TO_SPEAK. REQUEST_TO_SPEAK is required for stage voice channels. Grant the control bot VIEW_CHANNEL, SEND_MESSAGES, CONNECT, SPEAK, REQUEST_TO_SPEAK, MUTE_MEMBERS, DEAFEN_MEMBERS, MOVE_MEMBERS, USE_VAD, MANAGE_WEBHOOKS, MANAGE_CHANNELS and MANAGE_ROLES.

## 3. Gateway intents

The default Gateway identify payload uses GUILDS 1<<0, GUILD_VOICE_STATES 1<<7, GUILD_MESSAGES 1<<9, GUILD_MESSAGE_REACTIONS and GUILD_MESSAGE_TYPING. Set DISCORD_PRIVILEGED_INTENTS=true only after enabling GUILD_MEMBERS 1<<1, GUILD_PRESENCES 1<<8 and MESSAGE_CONTENT 1<<15 in the Developer Portal.

The privileged intents are GUILD_MEMBERS, GUILD_PRESENCES and MESSAGE_CONTENT. They stay opt-in because requesting them without Developer Portal approval closes the Gateway with Used disallowed intents. Portal approval is not held for the current text path: Discord-origin text reflection works with privileged intents off by using Gateway message IDs plus REST content fetch. With the switch off, /health reports message-content, presence and member-list enrichment as degraded.

## 4. Relay-set choice

The dispatcher chose the live GitHub Pages default relay set as the source of truth: wss://relay.damus.io,wss://relay.primal.net,wss://nos.lol,wss://relay.snort.social. NOSTR_RELAYS carries this default. ZELLOUS_RELAYS is an optional comma-separated wss override. No owner relay-set confirmation remains.

The startup reconciliation publishes a signed kind 30078 channel snapshot to the chosen set; live inventory reads it back. A relay set that rejects the snapshot or returns a stale inventory stops the final window.

## 5. Token redaction rules

The owner edits /config/workspace/zellous-discord/.env directly and keeps it at mode 600. Do not paste token values into chat, the spec, a transcript, a log, a report, a commit, a fixture or test output. The dispatcher should relay only that the credentials were supplied, not the values.

.env is ignored and excluded from every commit. Secret values are wrapped in SecretString, redacted by the structured logger, scanned in the worktree and git history by scripts/secret-scan.mjs, and omitted from .env.example. The scanner self-test injects a token-like temporary fixture and must fail that scan. A real token-like string appearing in a committed file is a publication-stopping defect.

## 6. Voice acceptance status

The pool is installed and voice reflects through one bot identity per occupied channel. What is still open is evidence, not credentials: the persisted real-human proof (see the last section), the owner's ear confirmation and the final witness windows. docs/DONE_CHECK.md holds the dated reads; AGENTS.md holds the rules (restart rule, proof sources, evidence freshness). Do not poll for credentials.

## 7. Current run status

Working: control-plane Gateway login, text and forum reflection with per-server names and avatars, live Pages pin and four-relay runtime source, read-only live inventory, /health, /ready, structured degraded status, token redaction, Discord voice join on presence from either side, and the Zellous voice bridge peer. Explicitly degraded when the switch is off: message-content, presence and member-list enrichment. Voice health reads degraded until a human has spoken within the evidence window (30 minutes for persisted evidence).

## 8. Restart procedure

Restart only outside a witness window, and never hold it for a voice channel to empty (owner rule, 2026-12-01: "never hold back rollouts"; the checks are the gate and a backup, and live:restart prints a one-line notice of who is in voice and restarts anyway): npm run live:restart stops the single live service, starts a new one from dist and waits for /health. Record stop and ready times in docs/DONE_CHECK.md. After a restart voice health stays degraded until a human speaks.

## 9. Reversible new-snapshot reconciliation

The 174 extra Discord channels from the earlier live-serve probe are historical. The owner authorized cleaning up duplicate channels on both Discord and Zellous. npm run cleanup preserves canonical channel IDs, reports exact before/after counts and IDs, deletes only bridge-created duplicate Discord IDs, publishes owner-signed kind 5 deletion requests for duplicate relay snapshot events, publishes one deduped owner-author kind 30078 channel snapshot and writes cleanup-backup.json at mode 600. npm run cleanup:rollback republishes the previous snapshot and recreates deleted Discord channels with new IDs. npm run cleanup:red-check proves no canonical channel is deleted and no new duplicate appears after read-only startup. destructive cleanup is limited to bridge-created duplicates. npm run snapshot:reconcile still reads all current Discord channels, publishes a signed kind 30078 snapshot containing all of them, records the previous snapshot content and event id in data/snapshot-backup.json, and reports discordCount, zellousCount, duplicateNames, eventId, previousEventId and rollbackPath. npm run snapshot:rollback republishes the previous content as a newer replaceable event. npm run snapshot:red-check proves startup remains read-only and creates no Discord channels when the expected snapshot already exists.

## 10. Stage 7 owner key decision

Owner-signed metadata, Discover listing, roles, channel snapshot and kind 42 chat use BRIDGE_PRIVATE_KEY_HEX from .env. The owner placed the matching 64-hex key there; do not paste it into chat again. Tests use a throwaway key. discover:publish and owner-signed live interaction are ready for the final witness window.

After the owner key is present: npm run discover:publish, npm run discover:query, npm run snapshot:reconcile, npm run snapshot:red-check and npm run serve:check prove owner-signed relays, exact counts, read-only startup and health. A browser/Discover DOM assertion must show the server card, joined channels and kind 42 chat before publication.

Key rotation status lives in AGENTS.md only.
## 11. Owner-authorized duplicate cleanup

Run npm run cleanup once. It preserves 21 canonical Discord channel IDs, deletes 481 bridge-created duplicate IDs, publishes a deduped owner-author kind 30078 channel snapshot, publishes owner-signed kind 5 deletion requests for duplicate relay snapshot events and writes cleanup-backup.json at mode 600. The command reports exact before/after Discord counts and IDs and relay event IDs. npm run cleanup:rollback restores the previous snapshot and recreates the deleted channels with new Discord IDs. npm run cleanup:red-check proves no canonical channel is deleted and no new duplicate appears after read-only startup. destructive cleanup is limited to bridge-created duplicates.

## Proving a real Discord human (realHuman.proven)

The persisted voice proof (data/voice-proof.json) records discordSource. A proof made with the 600 Hz test tone injector leaves realHuman.proven false. To make it true, a speaking Discord human must be audible in a live proof window:

1. Join the Discord voice channel the-room-inside-the-room-inside (channel id 1070605940530880562) in guild 367741339393327104 on a Discord client, unmuted and undeafened, with a working microphone (open mic or hold push-to-talk). The bridge bot joins the same channel by itself when you join; do not move or disconnect it.
2. Keep a Zellous human in the matching Zellous voice room the-room-inside-the-room-inside (a browser or headless identity that joined it), so the bot has a Zellous side and health shows discordHumanCount 1 and zellousHumanCount of at least 1 in voiceSessions.
3. Speak continuously at normal speaking volume for about 60 seconds (counting aloud works). Decoded audio must reach RMS 200 of 32768 for the audio to count, so a muted or very quiet microphone does not count.
4. Zellous tones are short announced bursts only: tell the owner before any tone plays, then run `TONE_ANNOUNCED=1 npm run voice:tone-peer -- 659 3` (the script refuses without TONE_ANNOUNCED=1 and refuses a burst over 5 seconds; never a held tone). probeRatio is cumulative, so send the burst while the human speaks and repeat a burst if the ratio stays under 0.2. While you speak, run on the bridge host: VOICE_PROOF_WAIT_MS=300000 VOICE_PROOF_TONE_HZ=659 npm run voice:proof (the 659 Hz tone must be playing from the zellous side and the service started with VOICE_PROBE_HZ=659; omit VOICE_PROOF_TONE_HZ when no tone plays). The script waits for a speaking Discord human, then watches a 30 second window, and posts the proof; then npm run voice:proof-red-check. A proof counts as real-human only when the service sees live (not persisted) Discord to Zellous audio in the window and a Discord human in the session; then data/voice-proof.json shows realHuman.proven true and discordSource real-human.
5. For the owner's ear confirmation, also listen on the Zellous side for the Discord speech and on Discord for the Zellous tone or voice and record what was heard in docs/DONE_CHECK.md condition 4.

The service must have been restarted after 3a2f8b7 for the stricter real-human rule (a synthetic-injector proof can no longer report realHuman.proven true).
