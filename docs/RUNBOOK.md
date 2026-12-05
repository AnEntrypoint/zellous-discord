# RUNBOOK.md

Operating the live bridge. AGENTS.md holds the rules; docs/OPERATOR_RUNBOOK.md holds credential and proof procedures; this file is what to do and what to read when something happens. Every command below is an npm script in this repository and every field named is one that /health or /metrics really returns.

## 1. What the service exposes

The health server binds HEALTH_HOST (default 127.0.0.1, port HEALTH_PORT, default 8789). Nothing leaves the host unless HEALTH_HOST is changed.

| Path | Answer |
|---|---|
| GET /ready | 200 once the sync engine runs, 503 while starting or stopping; the container HEALTHCHECK uses it |
| GET /health | JSON snapshot: status ok, degraded-idle, degraded or stopping (503 only while stopping), degradedFeatures, alerts, voiceActivity, gateway (Discord gateway: ready, recovering, resumes, disconnects, rebuilds), relays (configured, connected, down, quorum), voice* fields, voiceSessions, zellousVoiceBridge, rooms, messages |
| GET /metrics | Prometheus text, one `# TYPE` and one sample per series, names prefixed zdb_; loopback peers only unless HEALTH_AUTH_TOKEN is set, then the bearer token is required |
| GET /metrics.json | the plain counter map (same access rule) |
| POST /voice-proof | accepted voice proof; bearer token when HEALTH_AUTH_TOKEN is set, loopback peers otherwise |

Counters (names end _total) and gauges worth alerting on:

| Series | Meaning |
|---|---|
| zdb_bridge_restarts_total | process starts recorded in data/restart-count.json (probe instances do not count) |
| zdb_bridge_uptime_seconds | seconds since this process started |
| zdb_log_info_total, zdb_log_warn_total, zdb_log_error_total | log lines by level; a rising error counter is the first signal |
| zdb_relay_publish_sent_total, zdb_relay_publish_failed_total, zdb_relay_publish_relay_failures_total, zdb_relay_publish_rate_limited_total | wireweave relay pool publish outcomes: sent on at least one relay, failed on every relay, failures counted per relay, and budget rate limits |
| zdb_voice_frames_discord_to_zellous_total, zdb_voice_frames_zellous_to_discord_total | frames mixed and written in each direction since start |
| zdb_voice_audible_frames_discord_to_zellous_total, zdb_voice_audible_frames_zellous_to_discord_total | frames whose decoded energy cleared the audibility threshold (RMS 200) |
| zdb_voice_rtp_sent_total, zdb_voice_rtp_received_total, zdb_voice_rtp_sequence_gaps_total | Zellous voice bridge media counters |
| zdb_voice_discord_connection_lost_total, zdb_voice_discord_reconnects_total, zdb_voice_discord_reconnect_failures_total | Discord voice connection recovery |
| zdb_voice_decode_errors_total | Opus frames the playback meter could not decode |
| zdb_voice_discord_sessions_ready, zdb_voice_zellous_peers | gauges: Ready Discord voice sessions and Zellous peers connected to the bridge |
| zdb_ledger_rooms, zdb_ledger_messages | gauges from the ledger state |
| zdb_discord_gateway_ready, _down, _recovering, _ping_ms and the counters _disconnects_total, _reconnecting_total, _resumes_total, _rebuilds_total | the Discord gateway as the bridge sees it (see section 11) |
| zdb_relays_configured, zdb_relays_connected, zdb_relays_below_quorum | open relay sockets against the configured set |
| zdb_voice_discord_join_retries_total | Discord voice joins retried after a failure |
| zdb_publish_queue_depth, zdb_publish_tokens, zdb_publish_max_wait_ms | the relay publish gate: events waiting, tokens left in the bucket and the longest wait of an event sent so far |
| zdb_publish_shared_used, zdb_publish_shared_blocked_total | events in the host-wide 60 second publish window and how often it held an event back |
| zdb_publish_sent_total, zdb_publish_queued_total, zdb_publish_coalesced_total, zdb_publish_dropped_total (_overflow, _stale) | events sent through the gate, events that had to wait, replaceable events merged into a newer one while queued, and events dropped |
| zdb_backup_age_seconds, zdb_backup_last_ok | seconds since the last backup run (-1 none) and 1 when that run succeeded |
| zdb_voice_idle, zdb_voice_active, zdb_voice_broken, zdb_voice_unavailable, zdb_voice_humans | gauges for voiceActivity (exactly one of the four states is 1) and the humans in bridged voice channels |
| zdb_alert_<name>, zdb_alerts_firing | 1 while the named alert fires; the count of firing alerts |

Logs are one JSON object per line on stdout: time, level (debug, info, warn, error), optional component (voice, discord, zellous, forum), message and meta. Secrets are redacted before writing. Level is LOG_LEVEL. The live service writes to /config/workspace/tmp/zellous-discord/live-service-current.log (override with HYPERAGENT_SCRATCH). Useful filters: `grep '"level":"error"'`, `grep '"component":"voice"'`.

### Status values and voice idle versus broken

voiceReflectionComplete stays false until decoded audio has crossed both ways inside the evidence window; the status words only say whether that matters right now.

| status | Meaning |
|---|---|
| ok | nothing degraded, voice proven |
| degraded-idle | the only degraded feature is per-user-voice-reflection and voiceActivity.state is idle (no humans in a bridged voice channel, or humans present and nobody speaking, or still observing): nothing to fix |
| degraded | anything else: another feature is degraded, or voice is broken, active but not yet proven, or unavailable |
| stopping | shutdown in progress (HTTP 503) |

voiceActivity.state, decided from the Discord voice sessions, the Zellous bridge room and the last 30 seconds of packet and frame counters (5 second samples):

| state | reason | Meaning |
|---|---|---|
| idle | NO_HUMANS, NO_SPEECH, OBSERVING, JOINING | nobody to carry, nobody speaking, or less than 10 seconds of history |
| active | FRAMES_FLOWING | packets arrive and frames leave |
| broken | DISCORD_CONNECTION_DOWN, DISCORD_JOIN_STALLED, ZELLOUS_BRIDGE_ABSENT, DISCORD_TO_ZELLOUS_STALLED, ZELLOUS_TO_DISCORD_STALLED | humans are present and the path is down, a human has waited more than 20 seconds for the bot to join, the bridge peer is in no room, or at least 50 packets arrived in the window while fewer than a quarter as many frames left |
| unavailable | VOICE_POOL_ABSENT, VOICE_TOKENS_UNUSABLE | no usable voice token |

Before calling Zellous to Discord audio dead, read voiceActivity.zellousToDiscord and voiceActivity.zellousHumans. The cumulative frame counters and voiceReadinessReason stay at zero or unproven after a restart until a Zellous user has joined and spoken.

| zellousToDiscord | Meaning |
|---|---|
| NO_ZELLOUS_USER | no Zellous user is in a bridged voice room; silence toward Discord is expected |
| ZELLOUS_PEER_NOT_CONNECTED | a Zellous user is present in the room but the bridge has no connected voice peer |
| OBSERVING | less than 10 seconds of history |
| ZELLOUS_NO_PACKETS | present and a peer is connected, but no audio packets in the last 30 seconds: muted, silent or a dead session |
| ZELLOUS_TO_DISCORD_STALLED | packets arrive from Zellous but frames do not leave for Discord |
| FLOWING | Zellous audio is crossing |

## Alerts

The service evaluates rules every 30 seconds over the last 15 minutes of its own counters, logs "alert firing" and "alert resolved" (warn and info, so they never feed the error alert), lists the firing names in /health alerts and sets zdb_alert_<name>. `npm run alerts:check` reads /health and exits 1 when an alert fires or status is degraded or stopping (degraded-idle passes), for cron or an external watcher; process death is for the container HEALTHCHECK or an external poll of /ready, not an in-process alert.

| Alert | Fires when |
|---|---|
| log_errors | an error line was logged in the last 5 minutes |
| discord_gateway_down | the Discord gateway has been recovering or down for a full minute |
| relays_at_floor | fewer than four relays (BRIDGE_RELAY_FLOOR) are usable for a full minute; with five configured one loss is silent, two raise it (warn) |
| relays_below_quorum | fewer relays are connected than the quorum (3) for a full minute |
| backup_stale (warn) | no successful backup in 36 hours, none recorded, or the last run failed |
| relay_publish_failed | a publish failed on every relay in the last 10 minutes |
| voice_reconnect_failed | a Discord voice reconnect attempt failed in the last 10 minutes |
| voice_broken | voiceActivity.state has been broken for a full minute |
| publish_dropped | the publish gate dropped events (queue overflow, or an ephemeral event that waited more than 5 seconds) in the last 10 minutes |
| sb_commands_unregistered (warn) | /sb and /radio could not be registered at startup; one GitHub issue like every alert, closed once a restart registers them. Re-invite the bot with applications.commands, then restart |
| bridge_role_blocked (warn) | a bridge key is refused by policy or nothing can sign bridge state, for 5 minutes (/health bridgeRole, section 19) |
| mass_removal (warn) | deleting Discord threads or forum posts removed more than 200 bridged copies from Zellous in the last hour (zdb_bridge_thread_removal_copies_last_hour); expected after a deliberate clean-up, otherwise check who deleted what in Discord's own audit log |
| voice_decode_errors (warn) | 100 or more Opus decode errors in 5 minutes |

### Witness manifest

scripts/manifest.mjs is the single list of every witness, red check and gate step, with its window (offline, a, b) and a live flag. final-window.mjs, witness-suite.mjs and `npm run witness` all read it: `npm run witness -- --list`, `npm run witness -- tag:witness`, `npm run witness -- --window=offline`. test/unit/witness-manifest.test.ts fails when a manifest entry has no npm script, an id repeats, the offline window contains a live step, or a script file is not reachable from package.json. Lint (eslint src test scripts) runs in the offline window.

## 2. Restart

Rules (AGENTS.md): one live service; never restart inside a witness window; restart before the window and let the witness run on the process it started with.

1. Make sure the tree is pushed and window A is green: `npm run window:a`.
2. `npm run build` then `npm run live:restart` (never held for people in voice: the script prints a LIVE_RESTART_NOTICE line naming who is in voice and restarts anyway; the only checks are the gate and the backup from step 1, and a rejoin takes seconds). It stops the single service (SIGTERM, then SIGKILL after 15 seconds), starts a new one from dist and waits for /health. Expect about 12 seconds to ready.
3. Record the stop time, the ready time and the new pid in docs/DONE_CHECK.md.
4. Confirm: `curl -s localhost:8789/ready` is 200; `npm run health` shows status, messages and rooms equal to before; zdb_bridge_restarts_total went up by one; the log has no new error lines; `npm run voice:rail-witness` passes; `npm run profile:witness` and `npm run attribution:witness` pass.
5. Voice health reads degraded (VOICE_FRAMES_UNPROVEN) after a restart until a human speaks, and persisted voice evidence counts for 30 minutes. That is expected and not a defect.
6. Rollback: `git checkout <previous good commit>`, `npm ci --ignore-scripts`, `npm run build`, `npm run live:restart`, then return the branch to main.

Restart logs: live:restart keeps the log of the service it stopped as live-service-previous.log beside live-service-current.log, prints LIVE_RESTART_STEPS (the start steps and any Discord rate limit waits), and copies the new log to live-restart-slow-<time>.log when ready took over 15 s.

Slow start of a851b7e (2026-12-03, 36157 ms against about 4.5 s): the ledger shows the startup reconcile taking 28.8 s (snapshots 19:53:22.5, checkpoint 19:53:51.3) against 0.37 s on the next restart. The live service is in read-only inventory mode, so the only wait between those two points is the Discord channel and role read, and src/discord-rest.ts sleeps a 429 retry_after of up to 30 s. It did so silently, and the log of that run was overwritten, so the 429 is inferred and not seen. Headers read once the same evening support it: GET /guilds/{guild}/channels has its own bucket of 10 requests resetting after about 26 s (roles: 1000), and a window run reads it many times just before the restart. Each such wait is now logged ("discord rest rate limited, waiting") and counted in zdb_discord_rest_rate_limit_waits_total.

One channel list read at startup (2026-12-03): the carry gate, the Discord snapshot, the reconcile withholding and the bitrate watch share one read of GET /guilds/{guild}/channels (src/discord-channels.ts, shared for 20 s, forgotten at once on any Discord channel or role change and after the bridge creates a channel; a failed read is not kept). /health startup.channelListReads is the number of reads made before the health server listened and LIVE_RESTART_PASS prints it; npm run serve:check fails unless it is 1. A 429 on any read is still logged and counted (discord.rest_rate_limit_waits).

## 3. Ledger compaction

The ledger (data/bridge-ledger.jsonl) replays at every start. Compaction keeps the newest full record of every room, message, presence, profile, voice, worker, identity, suppression and checkpoint and turns older payloads into stubs that keep their idempotency keys, so replayed events are still recognised as seen.

1. Stop the service (`kill -TERM <pid>`, or the stop half of `npm run live:restart`). `npm run ledger:compact` refuses to run while /health answers.
2. `npm run ledger:compact`. It copies the ledger to data/bridge-ledger.jsonl.pre-compact (mode 600), writes the compacted file next to it and renames it into place, then prints record, stub and byte counts.
3. `npm run live:restart` and compare rooms and messages in /health with the numbers from before.
4. Undo: stop the service, `mv data/bridge-ledger.jsonl.pre-compact data/bridge-ledger.jsonl`, start.
5. A torn last line after a crash is repaired at start (the fragment goes to bridge-ledger.jsonl.torn, mode 600); a corrupt line anywhere else stops the start with its line number: restore the pre-compact copy or the last backup rather than editing the file.

On 2026-11-29 a compaction took the live ledger from 37,717,455 to 31,102,049 bytes with identical state. The gain is bounded because stubs keep the idempotency keys.

## 4. Owner key rotation procedure (not executed)

Background: the owner nsec appeared in chat before this work, so anyone holding it can sign as the Zellous server owner. It has not been rotated. Do not rotate it casually: rotation is a migration, not a key swap.

Why. The owner pubkey is the server's identity. The Zellous server id is `<owner hex>:discord-367741339393327104`, channel root hashes are derived from it, wireweave treats the signer of the kind 34550 server event as the owner and has no ownership transfer, and the bridge refuses to sign unless the key matches ZELLOUS_SERVER_OWNER_HEX (`requireOwnerKey`). A new key therefore means a new server identity: members must join it again, the old Discover listing and old channel roots are orphaned, and the old key stays valid on the relays for anything it already published.

Procedure, to run only on the owner's explicit go-ahead:

1. Freeze. Note the current state: `npm run health`, `npm run discover:query`, a copy of data/ (`cp -a data data.rotation-backup`, mode 700) and the commit.
2. Generate the new keypair on the bridge host, offline, with no echo to a terminal log or chat: `node -e "const {generateSecretKey,getPublicKey}=require('nostr-tools/pure');const k=generateSecretKey();require('fs').writeFileSync('new-owner.key',Buffer.from(k).toString('hex'),{mode:0o600});console.log(getPublicKey(k))"` prints only the public key. The file is ignored by git (*.key); delete it after step 4.
3. Last signature with the old key. While the old BRIDGE_PRIVATE_KEY_HEX is still in .env, sign kind 5 deletion requests for the old owner's replaceable events (the kind 34550 server event and the kind 30078 listing, roles and channel snapshot, found with `npm run discover:query`) using nostr-tools finalizeEvent in a one-off script; no npm script does this today (cleanup only deletes duplicate snapshot events). Relays may ignore deletions, so also tell users in the Discord channel which server to join. This is the only time the old key is used again.
4. Switch identity. In the ignored .env set BRIDGE_PRIVATE_KEY_HEX to the new key and ZELLOUS_SERVER_OWNER_HEX to the new public key; shred new-owner.key. In the repository change OWNER_HEX and REQUIRED_SERVER_ID in src/config.ts and every assertion of the old hex (scripts/config-check.mjs, test/unit/owner-identity.test.ts, test/integration/chat-mapping.test.ts, scripts/channel-root-red-check.mjs expectations, AGENTS.md, docs). `npm run window:a` must pass on the new identity.
5. Bring the new server up read-only first: `LIVE_INVENTORY_MODE=read-only` and ZDBRIDGE_READ_ONLY=1 are the defaults. The ledger still holds rooms mapped under the old server id, and an empty mapping plus two populated inventories once created 174 duplicate Discord channels, so do not enable reconcile until `npm run live:inventory` and `npm run cleanup:red-check` show no duplicate would be created.
6. Publish the owner bundle for the new identity: `npm run discover:publish`, then `npm run discover:query` (quorum of at least two relays), `npm run snapshot:reconcile` only with the owner's approval, then `npm run live:restart`.
7. Verify on the live client with a fresh visitor: `npm run source:truth` (server name 247420, logo, Discover card, forums), `npm run attribution:witness`, `npm run profile:witness`, `npm run ui:marker`.
8. Retire the old key: remove it from .env, shell history and any backup outside data.rotation-backup, then delete data.rotation-backup when the owner is satisfied. Record the dates in docs/DONE_CHECK.md and remove the open note in AGENTS.md.

If the owner prefers to keep the server identity, the only mitigation is to treat the old key as public: keep it out of every new log, and accept that its exposure stays an open operational risk.

## 5. Diagnosing silent voice

Silence has three layers. Read /health (`npm run health` or curl) and answer them in order.

1. Is anyone supposed to be heard?
   - voiceSessions is empty: no Discord human is in a bridged voice channel (the bot only joins for humans, Discord or Zellous). That is idle, not broken.
   - voiceSessions[].discordHumanCount is 0 and zellousHumanCount is above 0: Zellous to Discord can flow, nothing can flow Discord to Zellous until a Discord human joins and speaks.
   - voiceSessions[].connection is not ready, or zdb_voice_discord_connection_lost_total rises while reconnects does not: the Discord voice connection is down; look at the voice component log lines "voice connection lost" and "voice reconnect failed" and at voiceIdentityCount.
2. Is audio crossing, and in which direction?
   - voiceDiscordToZellousFrames and voiceZellousToDiscordFrames (or the zdb_voice_frames_* counters) rising means frames are written; flat means the source side is not delivering.
   - voiceDiscordToZellousAudible and voiceZellousToDiscordAudible (zdb_voice_audible_frames_*) rising means decoded energy is real. Frames rising with audible flat means the sender is silent (muted microphone, a hub forwarding silence, an RMS under 200); voiceReadinessReason then reads VOICE_AUDIO_SILENT_DISCORD_TO_ZELLOUS or VOICE_AUDIO_SILENT_ZELLOUS_TO_DISCORD and names the direction.
   - voiceAudio.discordToZellous and voiceAudio.zellousToDiscord show packetsIn, framesOut, sources, audiblePacketsIn, peakRmsOut and perSource energy for each speaker; voiceAudio.playerStatus and voiceAudio.discordPlayed show whether the Discord audio player is playing and what it consumed (peakRms, dominantHz, probeRatio at VOICE_PROBE_HZ). A source that has sent nothing for 15 seconds and has no queued audio is removed from the mixer and from perSource (sweptSources counts them, so sources and the perSource list shrink when a peer leaves). recentRms is the level of the recent audible frames and reads 0 once the last audible frame is more than a second old; judge silence by lastAudibleAgoMs (null means never audible). A player stuck idle with frames counted is a Discord-side playback problem; check zdb_voice_decode_errors_total.
3. Is the Zellous side connected?
   - zellousVoiceBridge.channel is null: the bridge peer is in no voice room (it parks in the first mapped voice room when idle); `npm run voice:rail-witness` fails in that state. While people are in a bridged Discord channel the client lists them as "via Discord" and hides the bridge's own entry; the witness then requires those rows under a voice channel (found by window B at 15:51Z on 2026-12-04, the first run with a person in voice).
   - zellousVoiceBridge.hub and hubIsBridge: the bridge should be the hub (stableRelay). A different hub that sends nothing starves the bridge: media.received flat while Zellous humans speak, or media.sequenceGaps rising.
   - zellousVoiceBridge.peers[].connection should read connected; media.sent should rise while the Discord side speaks (media.keepalive rises on silence by design).

Isolating a layer without a second human:

- Synthetic Discord to Zellous source: start the service with VOICE_TEST_TONE_HZ=600 (bursts at most 5 seconds, interval at least 5 seconds) and read voiceAudio.discordToZellous.output.probeRatio; synthetic frames never count toward the proof.
- Zellous to Discord (short announced bursts only, 1 to 5 seconds, announced to the owner first, TONE_ANNOUNCED=1 npm run voice:tone-peer -- 659 3; a held tone is refused): a Zellous peer playing a tone at VOICE_PROBE_HZ (659) should show voiceAudio.discordPlayed.<identity>.probeRatio near 1.
- `npm run voice:witness` (watches both directions for a window), `npm run voice:rail-witness` (bridge visible in the live rail) and `npm run voice:proof` with VOICE_PROOF_WAIT_MS (waits for a speaking Discord human).

Health reading degraded with VOICE_FRAMES_UNPROVEN right after a restart, with nobody speaking, is not silence: persisted evidence lasts 30 minutes and live counters start at zero.

## 6. Bridged message tags the client reads

The tag names are defined by wireweave, not by this repository: commit 9608f42 (src/chat.js, `_noteBridgeIdentity`) introduced zdb-name and zdb-avatar next to the older zdb-bridge and zdb-user: tags, and they are unchanged at the pinned live commit (LIVE_WIREWEAVE_PIN in src/config.ts; tag:witness reads chat.js and account.js at that commit on every run). The zellous client renders them since its commit 31e2072. A bridged kind 42 must carry:

| Tag | Value | Client rule |
|---|---|---|
| ["t","zdb-bridge"] | marker | the client only reads identity tags on events with this tag |
| ["zdb-name", name] | server nickname, else global name, else username | trimmed, first 64 characters; wins over kind 0 |
| ["zdb-avatar", url] | guild avatar, else user avatar, else Discord default | must match the client's image rule (https URL of 3 to 1900 characters without whitespace, quotes, angle brackets, parentheses or backslash, or a data:image URI), otherwise dropped |
| ["t","zdb-user:"+encodeURIComponent(name)] | legacy name | used only when zdb-name is absent |

`npm run tag:witness` proves this against the live relays: it posts a marker as the bot, reads the client's tag names and image rule from wireweave at the pinned commit, queries every configured relay for the bridged kind 42, and fails unless each copy carries the bridge tag, the server display name in zdb-name, the Discord avatar URL in zdb-avatar (accepted by the client's image rule) and the legacy tag, signed by the derived Discord author key. Its self-test runs in window A. If a wireweave pin change renames a tag, the witness reads the new names and fails until src/live/source.ts follows.

## 7. Relay set

Since 2026-12-03 the set has five relays; the text and evidence below about four describe the earlier set. One list in src/config.ts, BRIDGE_RELAYS, is the bridge relay set: the sync adapters, the voice bridge, the Discover publisher (publishOwnerBundle), the witnesses and the relay checks all read config.nostrRelays, which defaults to it (override with ZELLOUS_RELAYS). BRIDGE_RELAY_QUORUM is 3: every owner-signed event (kind 34550 server, kind 30078 listing, roles and channel snapshot) must be on at least three of the four relays (npm run discover:query). CLIENT_DEFAULT_RELAYS is what the live Pages client defaults to: the zellous peer adopted the bridge list as its client default (read from wireweave-bridge.js on 2026-11-29 at 23:12Z), so the two lists are now identical; scripts/live-alignment.mjs requires the two lists to share at least two relays so the client can see bridge events, and prints RELAY_ALIGNMENT_NOTE for the difference.

Set chosen on 2026-11-29: wss://relay.primal.net, wss://relay.snort.social, wss://relay.nostr.net, wss://nostr.sathoarder.com. For the zellous client defaults use exactly this list in this order.

Evidence (probe from this host at 21:25Z, a throwaway key, one connection per relay publishing a kind 34550, a kind 30078 and a kind 42 event, reading them back by id, then deleting them with kind 5; three rounds 20 seconds apart on the finalists):

| Relay | Connect | Kinds 34550, 30078, 42 accepted and read back | Verdict |
|---|---|---|---|
| relay.snort.social | 131 to 389 ms | 3 of 3 rounds | keep |
| relay.nostr.net | 149 to 357 ms | 3 of 3 rounds | add; limits publishing to 120 events per 60 seconds per IP ("rate-limited: too many events from your IP"), seen as 30 warn lines in window B on 2026-11-29 22:20Z, no event lost |
| nostr.sathoarder.com | 74 to 108 ms | 3 of 3 rounds | add |
| relay.primal.net | 485 ms, then timed out in rounds 2 and 3 | accepted when it connected | keep (asked), the least reliable from this host: it explains the occasional missed discover:query, which now retries once |
| nostr-01.yakihonne.com | 528 to 595 ms | 3 of 3 rounds | reserve |
| relay.nostr.wirednet.jp | 825 to 846 ms | 3 of 3 rounds | reserve |
| relay.noswhere.com | 108 to 176 ms | accepted, not read back | not used |
| offchain.pub, nostr.bitcoiner.social | connect | kind 42 refused (web of trust), others accepted | not used |
| relay.coinos.io | connect | kinds 42 and 34550 blocked | not used |
| nostr.wine, nostr.land, nostrplebs, einundzwanzig | connect | paid or NIP-05 only | not used |
| nostr.oxtr.dev | connect | write error (storage) | not used |
| relay.damus.io, nos.lol, relay.nostr.band, nostr.mom, relay.0xchat.com, relayable.org, wellorder, strfry.iris.to, hodl.ar, nostr.fmt.wiz.biz | no WebSocket upgrade from this host | not used |

Fifth relay added 2026-12-03 at the owner's request: wss://purplerelay.com. Bounded probe from this host (throwaway keys, three rounds 20 seconds apart, removed afterwards):

| Relay | Result |
|---|---|
| purplerelay.com | chosen: connect 82 ms, acknowledgements about 10 ms, kinds 34550, 30078, 0, 42, 11, 1111, 7 accepted and read back 7 of 7, d, e and s tag queries answered, 20 kB replaceable event replaced and delivered live to a second connection, 24 concurrent requests, 30-event burst accepted, deletion honoured, still served after 15 minutes; advertises 200 subscriptions and 131072 byte messages |
| nostr-01.yakihonne.com | reserve: all kinds, 170 ms, answers "too many concurrent REQs" below 24 |
| nostr.data.haus | reserve: all kinds, advertises only 20 subscriptions, too few headroom for the bridge |
| relay.fountain.fm | read back 2 of 7, tag queries empty |
| relay.noswhere.com | accepted, not read back |
| relay.ditto.pub | refuses public chat |
| relay.nostr.wirednet.jp | refuses ephemeral typing, read back 0 of 7 |
| nos.lol, nostr.mom, relay.damus.io, nostr-pub.wellorder.net, relay.mostr.pub, relay.nostr.bg, nostr21.com | no usable connection from this host |

The probe saw no rate limit on purplerelay at these volumes; its limit under heavier load is not known. It is one short observation, not a track record. The zellous client defaults include it since wireweave pin b456421 (2026-12-03). **Found 2026-12-03 06:46Z: it refuses publishes with "rate-limited: at most 2000 events per day, try again tomorrow".** The probe did not reveal this cap. The bridge sent 48 publishes in 195 s after a restart (about 21,000 a day if that rate held), so the cap is reached within hours and the bridge then backs off from this relay; it is not a dependable fifth relay for the bridge. With relay.nostr.net also blocking, three of five were usable at 07:14Z (quorum three, alert firing, issue 25).

Sixth relay added 2026-12-03: wss://relay.nostrcheck.me. It is not in the client defaults yet, so it adds margin for the bridge's own copies and reaches Zellous users only after zellous adds it to the wireweave default. Probes from this host (throwaway keys): NIP-11 advertises 50 subscriptions per connection, no payment, no restricted writes, no daily cap; kinds 30078, 42, 11 and 0 accepted, delivered live to a second connection and read back by author, d tag and e tag; 148 of 150 events accepted in 164 s (about 55 a minute) with one "rate-limited: too many messages" notice; 40 subscriptions open and none closed. A daily cap cannot be ruled out by a bounded test; /health publishing shows what each relay receives. Rejected the same day: nostr.data.haus (everything works, 20 subscriptions, fewer than the about 30 the live client holds), relay.fountain.fm and relay.noswhere.com (accept, do not serve back), nostr-01.yakihonne.com (kind 30078 not served by d tag), offchain.pub and nostr.bitcoiner.social (web of trust), nostr.oxtr.dev (rate limited), relay.nos.social (kind not allowed), relay.damus.io (this address is banned for rate violations), yabu.me and relay.ditto.pub (refuse some kinds).

Replaced 2026-12-04: relay.nostrcheck.me by x.kojira.io, following the client default since wireweave 7a8c670 (zellous docs/notes/relays.md: nostrcheck allows about 20 messages at once and 2 a second per address). Probe from this host the same day with a throwaway key: kinds 0, 7, 42, 30078 and 34550 accepted and read back, 60 of 60 subscriptions answered, 5 of 5 ephemeral events delivered, a 30 event burst accepted, nothing served after deletion; NIP-11 says 100 subscriptions and 500 events per answer.

Daily caps: RELAY_DAILY_CAPS (relay-url=events-per-day, default purplerelay.com 2000). A capped relay gets only lasting events (chat, forum, reactions, profiles, deletions, server data), never presence, signalling, rosters, speaking edges or typing, and its allowance grows through the UTC day up to nine tenths of the cap. /health publishing lists events per relay (last hour, today, allowance, withheld) and by purpose.

Quorum 3 of 6 survives the loss of any three relays. Replacing a relay: probe it (the probe is scratch tooling: connect, publish the three kinds with a throwaway key, read back, delete), edit BRIDGE_RELAYS and .env.example together, `npm run window:offline`, `npm run discover:publish` to republish the owner events to the new set, `npm run discover:query`, restart, and tell the zellous peer the new list.

## 8. Backup and restore

What is lost without a backup. data/bridge-seed.json (78 bytes) is the only source of every derived key: each Discord author's Zellous pubkey (discordMessageKey), the voice bridge key and the echo identities. Lose it and every bridged author gets a new identity on Zellous, so history stays attributed to pubkeys the bridge can no longer sign as. The ledger (data/bridge-ledger.jsonl) holds the room mapping and the idempotency keys; without it a start against two populated inventories can create duplicate Discord channels (the 174 channel incident). Before 2026-11-29 there was one copy of each and no procedure.

What the backup holds (src/backup.ts, BACKUP_FILES and voice-bridge/): bridge-seed.json, bridge-ledger.jsonl, bridge-echoes.json, forum-map.json, voice-bridge-key.json, wireweave-storage.json, voice-evidence.json, voice-proof.json, discover-events.json, restart-count.json, relay-heal.json, snapshot-backup.json, cleanup-backup.json and the voice-bridge peer storage. It never holds .env (the Discord tokens and the owner key stay with the owner), logs (voice-diag.jsonl, tone-bursts.jsonl), compaction leftovers (*.pre-compact) or temp files. Each file is gzipped, checksummed (sha256 of the plain bytes in MANIFEST.json), written at mode 600 inside a mode 700 directory backups/<UTC timestamp>/ (ignored by git). Set BACKUP_PASSPHRASE to also encrypt every file with AES-256-GCM (scrypt key); the passphrase is read from the environment only and never logged. BACKUP_DIR (default ./backups next to data) and BACKUP_KEEP (default 14) tune the location and retention.

| Command | What it does |
|---|---|
| npm run backup | writes the newest backup, prunes to BACKUP_KEEP (14), refuses to run without bridge-seed.json |
| npm run backup:verify [-- <name or latest>] | decrypts, checks every checksum, parses every JSON file, loads the ledger in a scratch directory (record, room and message counts) and says whether the seed equals the live seed |
| npm run backup:restore -- <name or latest> <new directory> | restores into a new or empty directory only; it never overwrites data/ |
| npm run backup:run | the scheduled cycle: backup, verify, scratch restore with a seed comparison, prune, last-run.json |
| npm run backup:check | a throwaway backup of the live data plus verify, in window A |

Restore procedure (disaster, or moving hosts): stop the service (kill -TERM or the stop half of `npm run live:restart`); `npm run backup:verify -- <name>`; `npm run backup:restore -- <name> /path/to/new-data`; move the damaged data aside (`mv data data.damaged`), move the restored directory to data (mode 700), put the owner's .env back, `npm run live:restart`; then confirm /health rooms and messages equal the verify output, `npm run profile:witness` and `npm run discover:query`. Do not edit the restored files.

Schedule, installed 2026-11-29 22:06Z on this host. systemd user units are not available here (the container runs s6 and has no user bus), so the schedule is a cron entry in the user crontab file that the host re-reads (/config/crontab, loaded by cron every 30 seconds). The block between the BEGIN and END markers is exactly:

```
# BEGIN zellous-discord-backup (installed 2026-11-29 by the bridge; delete everything from BEGIN to END to revert)
15 4 * * * cd /config/workspace/zellous-discord && BACKUP_KEEP=14 /config/nvm/versions/node/v24.20.0/bin/node dist/cli.js backup-run >> /config/logs/zdb-backup.log 2>&1
# off-host copy: uncomment and set the destination once one exists (one line)
# 45 4 * * * rsync -a --delete-after /config/workspace/zellous-discord/backups/ USER@HOST:/PATH/zdb-backups/ >> /config/logs/zdb-backup.log 2>&1
# END zellous-discord-backup
```

Each daily run (04:15 UTC) is `backup-run`: create the backup, verify it (checksums, JSON, ledger load, seed equals the live seed), restore it into a scratch directory and compare the restored seed byte for byte with the live one, prune to the newest 14, then write backups/last-run.json (mode 600, ok or the error). One log line (JSON) per run goes to /config/logs/zdb-backup.log; a failed run exits 1 and records ok=false. The service reads last-run.json at every scrape: zdb_backup_age_seconds (-1 when there is none) and zdb_backup_last_ok, and the backup_stale alert (warn) fires when the age passes 36 hours, no run is recorded or the last run failed. It was witnessed on 2026-11-29: a temporary every-minute entry with the same command fired under cron's own environment at 22:07:02Z and wrote ok=true with restoredFiles 14 and seedIdentical true, then was removed. Limits: the entry pins the node binary (v24.20.0 under /config/nvm) and the repository path; if either moves, backup_stale is the signal. The backups sit on the same disk as data/.

Revert: delete the block from /config/crontab (the previous file is saved byte for byte at /config/tmp/claude-1000/-config-workspace-zellous-discord/25d8e700-40f9-495c-b2d0-05fbf26571ac/scratchpad/crontab.before for this session, and the block is the only change); optionally delete backups/ and /config/logs/zdb-backup.log. Nothing else on the host was changed.

Off-host copy: there is no destination yet, so the rsync line stays commented. When a destination exists, replace USER@HOST:/PATH and remove the leading "# " from that one line in /config/crontab (backups are plain gzip files unless BACKUP_PASSPHRASE is set in the cron environment; for an untrusted destination add BACKUP_PASSPHRASE to the cron line so the files are encrypted before they leave). deploy/zdb-backup.service and deploy/zdb-backup.timer remain as systemd templates for hosts that have systemd.

Measured on the live data at 21:59Z on 2026-11-29: 14 files, 33.4 MB plain, 6.9 MB stored, verify read 74,741 ledger keys, 526 rooms, 415 messages and the seed matched; a restore to a scratch directory reproduced a byte-identical bridge-seed.json.

## 9. Pin follow pull requests

When live Pages starts serving a different wireweave commit than LIVE_WIREWEAVE_PIN, two scheduled workflows react: pin-drift (every 30 minutes) fails and opens an issue when the rule says so, see "When a pin move is followed", and pin-follow (every 4 hours) (.github/workflows/pin-follow.yml, scripts/pin-follow-pr.mjs) opens a pull request that does the edits: scripts/pin-follow.mjs moves the pin everywhere it is recorded (package.json, lock file, src/config.ts, the alignment scripts, the tests and the four drift documents), then the job runs npm run build on the branch pin-follow/<short sha>, commits, pushes and opens the pull request with the compare link, the files wireweave changed and the build result. A failed build opens a draft titled "[needs work]" with the output tail; a green one opens a normal pull request. No check runs in CI: run window A on the branch on the bridge host before merging. It never merges. It does not open a second pull request while one is open for the same commit. Hosted CI does not start on pull requests created with the Actions token. After a human merges: npm run backup:run, npm run live:restart (outside a witness window), then npm run window:b.

Passed pins (2026-12-04): the workflow opens nothing for a wireweave commit the pinned one already contains, or when the compare cannot be read, and closes any open pin-follow pull request whose commit the bridge has since passed, with a comment naming the pin.

Dry run: gh workflow run pin-follow.yml -f dry_run=true -f simulate_sha=<any wireweave commit> opens a draft "DRY RUN" pull request on pin-follow-dry-run/<sha> with the label pin-follow-dry-run; close it and delete the branch afterwards (gh pr close <n> --delete-branch).

### When a pin move is followed (rule changed 2026-12-04, dispatcher decision)

While zellous is building policy in many small pushes the bridge follows the newest pin live Pages serves on a fixed three hour schedule, skipping the pins in between, each time with the full window: window A, push, backup, restart, window B. npm run pin:follow (no argument needed) reads the live pin, refuses an older one and refuses a follow less than three hours after the last one. It follows sooner only when a witness against the live page failed or the page throws on load: the failure is recorded in data/live-page-failure.json, or the operator names it in PIN_FOLLOW_URGENT. PIN_FOLLOW_ANY=1 overrides every refusal; the pin-follow pull request job sets it. Nothing on this host starts a follow by itself; the schedule is when the next turn may take one.

pin-drift is red only when the lag passes six hours, counted from the oldest commit the bridge has not followed, when a live-page failure is recorded for the pin the bridge runs, or when the compare cannot be read (the lag is then unknown). Before that it prints PIN_DRIFT_WAIT and opens nothing. What the diff changes no longer matters, an event format change included. The hosted monitor sees only the lag; the failure record is on this host, so the cron alert is what turns red early. live:alignment follows the same rule: it passes with LIVE_ALIGNMENT_LAGGING when pin-drift would wait, passes with LIVE_ALIGNMENT_MOVED when the page moved while the window ran, and fails otherwise.

Why: seven pins in five hours on 2026-12-03/04 could not be absorbed by a window of about 45 minutes, and most counted as format changes. The earlier rules (at once on a format change, hourly otherwise, and a short check without restart for moves outside the wire) are gone; the history is in docs/PENDING_VALIDATION.md.

npm run graph:check (offline window) loads the built bridge with a resolve hook and fails if wireweave loads a file the import graph lacks, if a file loaded at runtime is in none of the three lists of scripts/lib/wireweave-wire.mjs (wire, quiet, barrel only), if a file in the bridge's graph is only listed as barrel only, or if the built bridge imports a wireweave specifier src does not show. When it names a new file, read it, decide whether the bridge must do its half of it, and list it in the same commit as the follow.

### Browser witness failures (cause work of 2026-12-04)

The driver (scripts/playwriter.mjs) names a cause for every failed browser run (BROWSER_CAUSE, scripts/lib/browser-cause.mjs, npm run browser:cause).

- "Inspected target navigated or closed" during warmup: zellous docs/js/page/boot.js reloads the page once when boot takes over 25 s or anything throws before the app is ready. Warmup writes nothing, so the whole run is retried once. The same error after warmup is not retried, because earlier steps may have sent messages.
- "[zellous boot]" console error other than the 25 s watchdog: the live page threw on load. Not retried; recorded as a live-page failure.
- "fetch failed", connection refused on the debug port: the browser itself exited. Measured with npm run browser:probe on 2026-12-04: on the browser root shared with the hyperagent project it exited about 5 and a half minutes after launch (05:13Z run: 415 s, the 04:08Z and 04:22Z witness runs: about 340 s), with Chromium reporting a clean exit; on the bridge's own root it answered for 536 s to the end of the probe. Which process closes the shared browser is not established. The bridge now always uses its own root (GM_BROWSER_CWD overrides). Not retried.

When a window witness that drove the browser fails for a cause that is not the harness's, scripts/final-window.mjs records it in data/live-page-failure.json, which turns pin-drift red if the bridge lags and allows an early follow; the same witness passing clears it.

### What hosted CI may check

Hosted CI builds the runtime image with its npm cache and runs the pin monitor. Checks run on this host through the gate. One exception, decided by the owner on 2026-12-03: the two image inspection steps in .github/workflows/ci.yml stay in CI, because they need a docker daemon this host lacks. They assert that the image runs unprivileged and holds no secrets or state (no .env, ledger, tests or docs), and that it declares the /ready health check. Nothing else that this host can run is added to CI.

Browser reaped by the host (2026-12-04): the host's shared browser guard (agentplug-runner daemon-guard) closes a browser older than about 300 s as "untracked-idle" while a run is still using it; the browser's record file is absent during each dispatch. The run then fails with fetch failed and a refused debug port. BROWSER_CAUSE names the guard, the pid and the age when .watcher.log of this repository's browser root shows the reap (GM_BROWSER_LOG overrides the path), and BROWSER_LIFE prints the dispatch and failure times with the browser events. Only the read-only browser witnesses (source:truth, voice:rail-witness, profile:witness) are run a second time, once, and only for that cause; every other browser witness fails, because a second run would write again. The retry does not cure it: a run that needs more than 300 s can be reaped again. The cure belongs in the guard: a browser with a dispatch in flight must count as tracked.

## 10. Relay publish gate

Why: relay.nostr.net refuses more than 120 events per 60 seconds per IP ("rate-limited: too many events from your IP"), the bridge talks to every relay from one IP through two relay pools (sync and the voice bridge peer), and wireweave's own per-pool budget (burst 30, 3 per second) allowed 180 events per minute per pool. src/publish-gate.ts is one process-wide token bucket in front of both pools (attached in createNodeWireweave; the pool's own budget is switched off). RELAY_PUBLISH_BURST (default 30) and RELAY_PUBLISH_PER_MINUTE (default 84) set it, and the configuration refuses a pair whose sum exceeds 120, so in any 60 seconds the bridge sends at most 114 events to each relay.

Behaviour: an event goes out at once when the bucket has a token and nothing is waiting; otherwise it queues in order. A queued replaceable event (kind 0, 3, 10000 to 19999, and 30000 to 39999 with the same d tag, such as the voice presence heartbeat) is replaced by a newer one for the same key instead of queuing twice (counted as coalesced). A queued ephemeral event (20000 to 29999, such as typing) older than 5 seconds is dropped as stale, a regular event older than 10 minutes likewise, and a queue longer than 1000 drops the oldest ephemeral event first and then the oldest event (counted as dropped, warn line "publish queue dropped events", and the publish_dropped alert). Nothing is dropped for ordinary traffic: the baseline is about 32 events per minute.

Witness: npm run publish:probe starts a fake relay that enforces a limit like nostr.net's (70 per 60 seconds) and two probe instances (bucket 10 plus 54 per minute) that fire the same burst of 60 distinct replaceable events, 20 events with one key and 10 ephemeral events. With the gate off (control) the relay rejected 20 events; with the gate on it rejected 0, received at most 62 events in any minute (bound 64), queued up to 61, delivered all 60 distinct events and only the newest of the same-key events (content 19), delivered no stale ephemeral event, counted 25 coalesced and 10 dropped stale, and the publish_dropped alert opened. Its self-test runs in the offline window, the full run in window A.

Budgets per author and direction (2026-12-04). Discord to Zellous: the relay publish gate is the direction budget, and while it is backed up its queue now takes one event per signing key in turn (each Discord person has their own key), and on overflow drops the oldest event of the key with the most queued; each key stays in order; nothing changes while the queue is empty. Zellous to Discord: each Zellous key may send 15 messages at once and 30 a minute, all keys together 60 at once and 120 a minute (BRIDGE_ZELLOUS_AUTHOR_BURST, _AUTHOR_PER_MINUTE, _TOTAL_BURST, _TOTAL_PER_MINUTE). A message over budget is not carried and not retried; the sender gets at most one failure mark and notice a minute and the log names the first eight characters of the key (zdb_bridge_zellous_over_author_budget_total, zdb_bridge_zellous_over_direction_budget_total). Limits: messages and their edits in channels and threads only (not forum posts or reactions), messages from before the last start are not counted, and since Zellous keys are free many new keys can use up the whole direction budget for as long as they flood.

Deletions (D2, 2026-12-04): kind 5 events wait in their own queue and go ahead of waiting messages, taking at most every other send while anything else waits (voice signalling still goes first). They never expire and are the last thing a full queue drops. A deletion removes the events it names from the queue (same signing key only), so a message deleted before it was sent never leaves the host, and a later resend of it is refused. Counters: zdb_publish_deletion_queue_depth, zdb_publish_deletion_max_wait_ms, zdb_publish_deletions_sent_total, zdb_publish_cancelled_by_deletion_total.

### IP-wide relay budget (added 2026-11-30)

The gate above counts one process. On 2026-11-29 window B logged 11 rate-limit rejections from relay.nostr.net although the service itself sent about 21 events per minute (279 events, none queued): the witnesses and probe instances publish from the same IP in separate processes, and nostr.net counts per IP. src/shared-budget.ts is a sliding 60 second window kept in one file (default /tmp/zdb-relay-publish-window.log, RELAY_BUDGET_FILE overrides it, mode 600, one timestamp line per published event, pruned when it grows) that every bridge process and every publishing tool consults: the gate sends an event only when its own bucket has a token and the shared window holds fewer than RELAY_IP_BUDGET_PER_MINUTE (default 100, at most 120) events, otherwise the event queues; the live helpers (src/live/discover.ts, chat.ts, reconcile.ts, cleanup.ts through src/relay-budget.ts) and the witnesses that publish (profile-witness, forum-witness, relay-heal) call acquire() first and wait for room. The check and the record are two steps, not one atomic operation, so two processes can overshoot by a few events; the 20 event headroom under nostr.net's 120 absorbs that. Probe instances that talk to fake relays use their own budget file. Metrics: zdb_publish_shared_used (events in the shared window) and zdb_publish_shared_blocked_total (times the shared window held an event back). Witness: test/unit/shared-budget.test.ts, whose last test starts three separate processes that pull 30 events through one file with a limit of 8 per 2 seconds and fails if any window holds more.

Host-wide budget and test harnesses: restart:resume starts one hub and three client processes beside the live service, all on the same host budget (100 per minute), so on 2026-11-30 their signalling was held back (zdb_publish_shared_blocked_total reached 381 on the live service) and the witness failed with "the client never heard the bridge" on both the new and the old wireweave source. Each harness child now gets its own RELAY_BUDGET_FILE (a simulated separate host) and the witness passes (sigkill resume 3829 ms against the 8000 ms limit). A burst of tools on this host will still be limited by the shared file by design.

Atomic reservation (fix 2026-11-30): the shared budget used to check room and then record in two steps, so three processes could each see room and together exceed the limit (the cross-process unit test failed in about two of five runs with 9 events in a 2 second window against a limit of 8). tryRecord now checks and records under a lock file (path plus .lock, stale after 2 s, fail-open after 1.5 s and counted in lockTimeouts), and the publish gate and acquire both use it.

Publish budget per relay (2026-12-03). Events a day the bridge aims for on each relay without a cap, from the intervals in code:

| Source | Interval | Nobody anywhere | Voice room in use |
|---|---|---|---|
| parked voice presence | 10 s alone, 5 s with anyone else in the room (PresencePace) | 8,640 | 17,280 at the in-use rate |
| guest rosters | 10 min empty room, 45 s with guests, at once on change | 144 per room | 1,920 per room with guests |
| voice limits | on change, refreshed every 10 min | 144 | 144 |
| speaking edges | on, repeated every 3 s while speaking, off after 700 ms of silence, at most 5 a second per person | 0 | measured below |
| messages, profiles (at most every 6 h while unchanged), reactions, deletions | on activity | 0 | on activity |

Speaking edges with people talking (measured 2026-12-03: the bridge's own speaking detector, guest engine and publisher fed 20 ms packets on a timed pattern for 120 s each, counting events handed to the pool; the speech timing is synthetic, no human or live room was involved):

| Pattern | Edges a minute | Per hour of that pattern |
|---|---|---|
| one person talking without a pause | 20 | 1,200 |
| two people taking turns of 4 s | 45 | 2,700 |
| four people, turns of 1.5 s | 67 | 4,020 |
| four people each making a 0.3 s noise every 1.2 s (worst case) | 399 offered, 81 sent through the gate | 4,900 |

With the 12 voice presence beats and about 2 other lasting events a minute, two to four people talking cost about 60 to 80 events a minute on each uncapped relay, close to the host budget of 100. The gate keeps messages ahead of edges: edges leave a reserve of 10 tokens, a lasting event passes edges already waiting, waiting edges collapse to the newest per person and expire after 5 s. In the worst case above a message offered every 5 s waited 0 ms (23 of 23 delivered, 632 edges collapsed). Daily-capped relays get no edges.

Before these cuts the idle bridge sent about 17,280 presence and 1,920 per empty room a day. The client drops a voice participant silent for 15 s and a stored presence older than 30 s, which bounds the alone interval. /health publishing shows the real numbers per relay and per purpose; a daily-capped relay gets lasting events only (section 7).

Temporary files (2026-12-04): npm run unit, npm run integration and every window entry run with their own TMPDIR (scripts/tmp-run.mjs, scripts/lib/run-tmp.mjs), which is removed afterwards; anything left in it apart from the tsx and Node compile caches fails the run with TMP_LEFTOVER. ZDB_TMP_REPORT_ONLY=1 makes a window print leftovers without failing. Tests make directories through test/tmp.ts. The host wide publish budget file and the shared browser keep the original temp directory (ZDB_SHARED_TMP).

## 11. Connectivity truth, self-healing and the chaos pass

What health says. /health carries gateway and relays, and two more degraded features: discord-gateway (the gateway is recovering or not ready) and relays-below-quorum (fewer open relay sockets than the quorum of 3 out of the configured set), both of which make the status degraded (not degraded-idle). One relay down is reported in relays.down but keeps the status, because the quorum holds. A voice human whose bot has not joined reads idle JOINING for 20 seconds and then broken DISCORD_JOIN_STALLED.

A relay that refuses the bridge (src/relay-blocks.ts). A publish answered with a refusal of the sender ("temporarily blocked", banned, "rate-limited:") puts that relay on backoff: 10 minutes for a block, 1 minute for a rate limit, doubling to 6 hours, or the time the relay states. No events are sent to it meanwhile; reads stay connected. When the time is up one publish is sent as a probe; an accept clears the block, another refusal doubles it. A refusal of one event (kind not accepted, bad signature) does nothing. While blocked the relay does not count toward the quorum of 3: /health relays.blocked and relays.refusals, /metrics zdb_relays_blocked, zdb_relays_at_floor and zdb_relays_publishes_withheld, alert relays_at_floor before the quorum is lost and relays_below_quorum after. The service (not probe instances) keeps the state in data/relay-blocks.json across restarts, for configured relays only; delete the file and restart to retry at once.

Three things the chaos pass found and fixed (2026-11-29):

1. discord.js reports ready when it is not. After client.ws is destroyed the library emits one ShardReconnecting, never resumes, and client.isReady() and client.ws.status stay Ready for as long as you look. gateway.ready is therefore isReady() and not recovering, where recovering starts at the first ShardDisconnect or ShardReconnecting and ends at ShardResume or ClientReady. A watchdog (checked every 2 seconds) rebuilds the Discord client (a new Client, new login, the same handlers) when recovering lasts longer than GATEWAY_RECOVERY_GRACE_MS (30 seconds by default), with a backoff up to 60 seconds when the login itself fails (the gateway rebuild failed error line raises log_errors). A short drop is resumed by the library in about 100 milliseconds and shows only in the resumes counter.
2. wireweave's relay pool rotates a failing relay out for one of its own fallback relays (offchain.pub, nostr.wine and others, which the probe showed refuse writes), which would silently change the quorum set. The bridge pool now has autoRotate switched off, so the relay set is the configured BRIDGE_RELAYS and relays.configured equals relays.connected plus relays.down.
3. A failed Discord voice join was logged and never retried: the human stayed unserved until they left and rejoined. A failed join, or a pool with no free identity, is now retried with a backoff of 2 seconds doubling to 30 seconds while the human is still in the channel, counted in zdb_voice_discord_join_retries_total, and cancelled when the human leaves.

The pass itself: npm run chaos:probe (window "chaos", not part of window A because it takes about two minutes and uses the real Discord gateway) starts a probe instance on a copy of the identity seed and ledger in a temp directory, with four fake local relays and GATEWAY_RECOVERY_GRACE_MS 6 seconds, and checks /health the whole time. Phases: one relay dropped and restored (status unchanged, relay named, healed), two relays dropped (below quorum, degraded, alert after a minute, healed, alert resolved), the gateway socket killed every 300 ms for 4 seconds (counters move, ready again), the gateway manager destroyed (health reads degraded with discord-gateway within a second, the client is rebuilt, the status returns), and after the flap and after the kill a Discord message posted by REST must arrive at the relays as a kind 42 event. The voice join delay and retry are covered by test/integration/chaos-voice.test.ts (a fake connection that lands 600 ms late, one that fails twice, one that fails until the human leaves) because a real second voice join would collide with the live bot.

## 12. Watchdog (process supervision)

Why: the live service is started by npm run live:restart as a detached process whose parent is PID 1 (s6-svscan supervises cron, not the bridge), so nothing restarts it if it dies or hangs. Observed on 2026-11-29: parent PID 1, no supervisor entry for the bridge.

What it is: scripts/watchdog.mjs, run once a minute. It checks the number of dist/cli.js serve processes and GET /ready (4 second timeout). The decision logic is src/watchdog.ts (unit-tested):

- It restarts for exactly two causes: no service process, or a process whose /ready does not answer 200. A service that answers /ready is healthy for the watchdog whatever /health says (degraded-idle voice, firing alerts, a gateway outage, relays below quorum); those are for the alerts, not for a restart.
- Three consecutive failed checks (about 3 minutes) before any restart, so the 14 second manual restart and short blips never trigger it.
- Backoff and cap: the gap required between restarts doubles with each restart inside the hour (5 minutes before the first, then 10 minutes, then 20 minutes) and at most 3 restarts happen in any rolling hour. At the cap the watchdog stops restarting, exits 1, and writes one distinct line to /config/logs/zdb-watchdog-alert.log (JSON, "level":"alert","event":"WATCHDOG_CIRCUIT_OPEN", repeated at most every 30 minutes while it lasts) and to stderr. data/watchdog.json records capHits and circuitOpenAt; the service exports them as zdb_watchdog_cap_hits_total, zdb_watchdog_circuit_open and zdb_watchdog_restarts_last_hour, and the watchdog_circuit_open and watchdog_restarted alerts open in /health once the service is back up (a healthy check closes the circuit again).
- It never restarts while a witness window or a restart is running: window B writes data/window.lock (removed at the end) and scripts/live-restart.mjs writes data/restart.lock for the length of its run (the watchdog's own restart goes through it, so a second watchdog run sees the lock). A lock whose process is gone, or older than 45 minutes (window) or 10 minutes (restart), is ignored.
- More than one live service process is reported as a conflict and never touched. Probe instances (processes started with ZDBRIDGE_PROBE=1, as every witness probe is) are not counted and are never stopped by scripts/live-restart.mjs; before this was fixed the watchdog logged a "conflict" line every minute while window A was running its probes, and a dead live service next to a running probe would have been restarted by a script that also stops the probe.
- State is data/watchdog.json (mode 600). Every decision that is not "ok" is one JSON line in /config/logs/zdb-watchdog.log. npm run watchdog -- --dry-run prints what it would do and writes nothing.

Witness: npm run watchdog:probe (window A) runs the same script against a probe instance and checks the whole policy: kill -9, first check waits and the second restarts (new pid, /ready 200); three checks skip under a window lock and two under a restart lock while the probe stays down; a probe that is degraded-idle but ready is left alone (status "degraded-idle", action none); a third restart works, the fourth inside the hour is refused (circuit-open, exit 1, exactly one alert line, probe left down); the revived probe then exports zdb_watchdog_circuit_open 1, zdb_watchdog_cap_hits_total 1 and zdb_watchdog_restarts_last_hour 3 and opens the watchdog_circuit_open alert in 1.5 seconds; a healthy check closes the circuit. Evidence 2026-11-29 23:52Z: logActions wait, restart, skip, skip, skip, wait, restart, skip, skip, wait, restart, wait, circuit-open, circuit-open, none.

Limits: it does not detect a service that answers /ready but is broken (alerts do that), and it cannot restart a host that is down.

Installed on this host, 2026-11-29 23:55:55Z (the only host change of this step), as a block in /config/crontab (the file cron re-reads every 30 seconds; there is no systemd user bus in this s6 container):

```
# BEGIN zellous-discord-watchdog (installed 2026-11-29 by the bridge; delete everything from BEGIN to END to revert)
* * * * * cd /config/workspace/zellous-discord && /config/nvm/versions/node/v24.20.0/bin/node scripts/watchdog.mjs > /dev/null 2>> /config/logs/zdb-watchdog.err
# END zellous-discord-watchdog
```

First run under cron at 23:57:02Z: data/watchdog.json written at mode 600 with failures 0 and lastOkAt set, no decision lines (the log only gets lines when something is not ok), /config/logs/zdb-watchdog.err empty, and the live service (pid 2429822) untouched. Revert: delete the block from /config/crontab (the file as it was before is saved for this session at /config/tmp/claude-1000/-config-workspace-zellous-discord/25d8e700-40f9-495c-b2d0-05fbf26571ac/scratchpad/crontab.before-watchdog; the backup block above it is a separate block and stays); optionally delete data/watchdog.json and the three /config/logs/zdb-watchdog* files. Where to look: /config/logs/zdb-watchdog.log for restarts and waits, /config/logs/zdb-watchdog-alert.log for the cap alert, zdb_watchdog_* metrics and the watchdog_restarted and watchdog_circuit_open alerts in /health (they appear once the service has been restarted onto a build that exports them).

## 13. Alert delivery: one GitHub issue per alert kind

Decision (owner, 2026-11-30): alerts go to GitHub issues on AnEntrypoint/zellous-discord; GitHub notifies the repository owner, so there is no new destination or credential. The host uses the GitHub CLI login that already exists for this repository (account lanmower, config at /config/.gmweb/cache/.config/gh, which cron reaches through GH_CONFIG_DIR); nothing was added to disk.

scripts/alert-issues.mjs runs once a minute from cron and reads five conditions, each mapped to one alert kind and one open issue:

| Kind (label alert:<kind>) | Condition | Source |
|---|---|---|
| relays-below-quorum | the service's relays_below_quorum alert (fewer than 3 open relays for a minute) | /health alerts |
| gateway-down | the service's discord_gateway_down alert (gateway recovering or down for a minute) | /health alerts |
| slash-commands-unregistered | /sb and /radio could not be registered on the guild at startup (sb_commands_unregistered) | /health alerts and soundboard.registration |
| watchdog-cap | the watchdog hit its restart cap (circuitOpenAt set) | data/watchdog.json, last line of /config/logs/zdb-watchdog-alert.log |
| backup-failed | the last backup run failed, none is recorded, or it is older than 36 hours | backups/last-run.json |
| pin-drift | live Pages serves a different wireweave commit than LIVE_WIREWEAVE_PIN | the pin-drift workflow (every 30 minutes, GitHub-side; by the rule in section 9: after six hours of lag, or at once for a recorded live-page failure) |

Dedup and lifecycle (scripts/lib/issues.mjs, unit-tested with a fake GitHub): while a condition fires there is exactly one open issue for its kind, found by its label; it is created once, edited (never duplicated) when its details change (a hash of the details is kept in the issue body; volatile numbers such as seconds are not part of it) or after 6 hours as a liveness refresh, and left alone otherwise, so a steady alert makes no GitHub call at all. A condition that is clear for 5 consecutive checks closes the issue with a "Cleared at" comment (the pin-drift workflow closes after 1 clear check). Firing again opens a new issue. A second open issue of the same kind (for example after the state file data/alert-issues.json is lost) is closed as a duplicate of the lowest number. When the service cannot be reached the relay and gateway conditions are unknown: nothing is opened or closed on them (a dead service is the watchdog's job and ends in watchdog-cap if it cannot be restarted). Issues are titled "[alert] ..." and carry the labels alert and alert:<kind>.

Installed on this host, 2026-11-30 (block in /config/crontab, revert by deleting it):

```
# BEGIN zellous-discord-alert-issues (installed 2026-11-30 by the bridge; delete everything from BEGIN to END to revert)
* * * * * cd /config/workspace/zellous-discord && GH_CONFIG_DIR=/config/.gmweb/cache/.config/gh /config/nvm/versions/node/v24.20.0/bin/node scripts/alert-issues.mjs >> /config/logs/zdb-alert-issues.log 2>> /config/logs/zdb-alert-issues.err
# END zellous-discord-alert-issues
```

The log only gets a line when something changes. npm run alert-issues -- --dry-run prints the conditions without touching GitHub.

Witness: npm run alert-issues:probe (window "chaos", real GitHub issues under the labels alert-probe and alert-probe:<kind>, titles "[PROBE]") drives the four host kinds from a fake health endpoint, a temp watchdog state and a temp backup directory: the first run created four issues, one per kind (#14 to #17 on 2026-11-30 00:30Z); two repeat runs changed nothing; a changed detail edited only the relay issue; deleting the state file created no duplicates and no edits; with the service unreachable nothing was opened or closed on the relay and gateway kinds; two clear checks closed all four with a "Cleared at" comment and none stayed open. Findings of the first probe runs, fixed: the backup issue was edited every minute because its details carried the age in seconds (now hours), a lost state file rewrote every issue (the issue's own update time is adopted), and the harness had blocked its own fake health server with a synchronous spawn (no product bug). The pin-drift workflow is witnessed by dispatching it with simulate=true (a "[DRY RUN]" issue under alert-dry-run:pin-drift).

## 14. Voice limiter and radio

Limiter: both mixers run src/voice/limiter.ts instead of a hard clamp. Quiet mixes are untouched; a mix whose peak exceeds 28000 is attenuated within the frame and a tanh knee caps it at 30800. Look at /health voiceAudio.*.limiter or the voice_limiter_* metrics: limitedFrames growing means speech plus clips are being limited. npm run clip:witness proves it offline.

Radio decoder (operator install): the bridge needs an ffmpeg on PATH for radio and never ships one. On Debian or Ubuntu: apt install ffmpeg (or put a static build somewhere and set RADIO_FFMPEG to its absolute path). Check with ffmpeg -version, restart is not needed: the bridge looks again every second. Without it /health shows the degraded feature radio-decoder-missing, but only while a radio is configured on; nothing else is affected.

Reading radio state: /health radio.state is idle, off, not-served (a radio is on elsewhere but the bridge is not serving that channel), starting, playing, backoff, failed (5 consecutive failures; retried after a config change or 15 minutes), decoder-missing or blocked (the stream host resolves to a private address; set RADIO_ALLOW_PRIVATE_HOSTS=true only for a local stream you trust). radio.lastError names the last reason. Metrics: radio_playing, radio_restarts, radio_stream_failed, radio_decoder_missing. Design, limits and the schema assumptions are in docs/SOUNDBOARD_RADIO.md.

Pin follows and the Node audio context: the bridge runs wireweave on a Node stand-in for AudioContext (src/wireweave-node.ts). Pin 2f9d65f added a clip bus that calls createDynamicsCompressor, which the stand-in lacked, so every Zellous voice join failed with "ctx.createDynamicsCompressor is not a function" (live from the 04:01:43Z restart until the fix; the parked join failed, no human was in voice). The stand-in now offers those nodes and stays "suspended" so wireweave keeps sending the bridge's own stream (a "running" context would switch it to the empty clip-bus stream and silence the bridge). test/unit/wireweave-node-audio.test.ts builds the pinned clip bus on the stand-in and fails on both mistakes. If a join fails after a pin follow with "... is not a function", extend the stand-in the same way.

Operator ffmpeg on this host (installed 2026-11-30 05:13Z by the operator's request, not shipped): /config/.local/bin/ffmpeg, a static aarch64 build (ffmpeg 7.0.2, johnvansickle.com, GPL-3.0-or-later, sha256 6bb182d0d75d23028db82e9e4f723ca69b853d055698486e6984ddb2c06fb8ce). /config/.local/bin is on the PATH of the live service and of the cron jobs, so health radio.decoder.found became true without a restart and zdb_radio_decoder_missing stays 0. To revert: rm /config/.local/bin/ffmpeg (health then reports radio-decoder-missing again only if a radio is configured on). With it on PATH, npm run radio:witness also runs the real-ffmpeg case.

Soundboard rules from the schema: a clip's volume is applied as gain; a mute list counts when signed by a moderator or above and only against a lower rank; a Discord player has no pubkey, so the mute list is applied to the bridge's own voice key, because a clip played from Discord is the bridge's track (a moderator muting that key stops /sb with "muted by a moderator"). Room limits as in the schema: no more than 6 admitted plays in 10 s and 2.5 s between plays in the room, in addition to the 5 s per-user cooldown.

Radio probe (stage 4 end to end): npm run radio:probe -- up starts a second bridge process on a throwaway server (owner key generated into /config/workspace/tmp/zdb-radio-probe/owner-key.json at mode 600 and never printed, server id owner:radio-probe, Discord side mocked by ZDBRIDGE_PROBE_DISCORD_MOCK, real relays, health on 127.0.0.1:8798, 8795 belongs to watchdog:probe, one seeded voice room radio-probe that the probe's Zellous voice bridge parks in) and a local MP3 stream (ffmpeg sine 523 Hz, http://127.0.0.1:18993/station.mp3). An admin key is generated into admin-key.json (mode 600) and listed in an owner-signed roles event, so a headless client on this host can sign radio configs as that server's admin by reading that file; add another admin with radio:probe -- add-admin <pubkey hex>. radio:probe -- witness drives owner, non-admin and unreachable-stream cases and judges decoded energy, dominant frequency, volume, off latency and failure visibility from the probe's /health and /metrics; radio:probe -- peer-watch <minutes> records what an external admin does. down stops both processes, clean deletes the directory. The probe never uses the live owner key or the live state; it must be started with ZELLOUS_SERVER_OWNER_HEX set to the throwaway pubkey, because the owner identity otherwise falls back to the live owner constant (the first start of this probe ran as the live owner pubkey with a throwaway signing key and was stopped and restarted before any event was published for it).

Static ffmpeg and DNS: the static aarch64 ffmpeg installed here cannot resolve host names, so handing it a station URL fails with "Failed to resolve hostname". The bridge therefore fetches the station itself (RADIO_FETCH_MODE=bridge, the default) and feeds ffmpeg through a pipe; set RADIO_FETCH_MODE=ffmpeg only with a distro ffmpeg that resolves names and only if you need HLS.

Live radio check: npm run radio:live-check -- radio publishes a radio config for the live served channel signed with the bridge's owner key (read from the environment by the process, never printed), a 523 Hz tone from docs/assets/radio-tone-523.mp3 at volume 0.2, holds it about 50 seconds, measures decoded energy and frequency in both mixers from /health, publishes off and checks that both mixers and the decoder are clear within 2 s. Anyone in that Zellous voice channel hears the tone, so announce the times first. The off event stays on the relays as the replaceable config (on false, empty url), which is the idle state. npm run radio:live-check -- sb-info is read only: it reports whether the sb command is registered in the guild and how many clips the live board holds.

Live /sb check: npm run sb:live -- add makes a 0.8 s 880 Hz beep with the operator ffmpeg, uploads it to a Blossom server with a 24242 auth signed by the owner key (from the environment, never printed), checks the stored blob's hash and publishes the owner's board event with that single clip (id probe-beep, allow all, volume 0.6). A person in the bridged voice channel then types /sb list and /sb play clip:probe-beep. npm run sb:live -- watch <minutes> logs the humans, plays, refusals, errors and any sb- mixer source. npm run sb:live -- remove publishes the owner's board with no clips (the blob stays on the Blossom host; the owner can delete it with a BUD delete).

Discord to Zellous level (2026-11-30): the owner reported the Discord to Zellous direction quiet. Measured live with two Discord speakers and one Zellous human in the bridged channel: Discord speech at the mixer input read rms 1700 to 4400 (frame peaks up to 14800), the mixer output read rms 1800 to 3600, and a headless Zellous listener (npm run voice:level -- 45, scripts/voice-level-probe.mjs, joins the served room with its own key and meters what the bridge peer sends after decoding) read the same levels within about 10 percent, so the bridge adds no loss on the path (stereo decode, mix, Opus encode, RTP); the speech itself is simply low next to a Zellous browser microphone. Fix: a per-source makeup gain (src/voice/mixer.ts AgcOptions) on the Discord to Zellous mixer only: frames above rms 400 raise the source gain toward VOICE_AGC_TARGET_RMS (default 4500) with a ceiling of VOICE_AGC_MAX_GAIN (default 3, about 9.5 dB), fast to reduce and slow to raise, never cutting and never boosting noise below the gate, followed by the soft limiter. Set VOICE_AGC_TARGET_RMS=0 to turn it off. perSource shows agcGain. It loads on the next restart.

Zellous usernames on Discord (2026-11-30): a message sent from the Zellous client used to show "[npub1nz9...cz42] text" in Discord, because the bridge only knew the npub form. The bridge now resolves the name the way the Zellous client shows it (src/live/names.ts): the server nickname (kind 30078 d zellous-nick:<serverId> signed by that pubkey) first, then the kind 0 name, then display_name, then username, then the npub form (the zellous doc docs-profile-names.md: the client shows nick then name then the short npub; display_name and username are the friendlier last resorts it allows before the fallback). Each lookup closes its relay subscription as soon as it settles (found on 2026-11-30: kept open, the name subscriptions filled the per-relay request limit of the relay pool, queued behind the others and every name timed out to the npub form in the live service while a standalone run worked). Each author is fetched once from the relays (4 s cap, 10 minutes cache, 30 seconds for authors with no name yet, 300 authors watched) and events from other keys, forged signatures and other servers are ignored; names are cleaned of control characters and square brackets. Forum posts and replies use the same resolver. Messages that carry an explicit bridge attribution tag keep that name. profile:witness checks this against the real client rows (assertNameRow and its self-test).

No transmitting into the live room (rule from the owner, 2026-11-30, no exceptions): nothing may play a tone, clip or radio into the live bridged room (the served channel of ...:discord-367741339393327104) unless the owner has said in the conversation that a tone may play now. The scripts that can transmit refuse to run without LIVE_TONE_OK=1, checked inside the script: voice:tone-peer, radio:live-check -- radio, sb:live -- add (publishes the clip that /sb play would play) and voice:proof with VOICE_PROOF_TONE_HZ. A real-human voice proof needs only the owner's speech: run VOICE_PROOF_WAIT_MS=600000 npm run voice:proof with no tone variable and no tone peer. Probes on throwaway servers (radio:probe) and offline witnesses are not affected. VOICE_TEST_TONE_HZ stays 0 on the live service. Setting LIVE_TONE_OK=1 myself is only allowed right after such a statement.

Discord guests in the Zellous voice room (stage 10, built against wireweave docs-voice-guests.md at 0ded4bd): the bridge signs, with the server owner key (the signer rule is creator or admin; if the bridge key is not the owner, health guests.state says signer-not-owner and nothing is published), a roster event (kind 30078, d zellous-voice-guests:<roomId>, tag s the server id, content {v:1, ts, guests:[{id, name, avatar, selfMute, selfDeaf, since}]}) whenever a Discord human joins, leaves, moves, changes name or avatar, or self-mutes or self-deafens, debounced 400 ms, plus a heartbeat every 45 s while guests are present (clients expire a roster after 120 s) and one empty roster when the last guest leaves; and ephemeral speaking edges (kind 20043, tags r, u, s 1 or 0, ms) from the Discord receive stream: a start on the first real Opus packet of a speaker, a stop 350 ms after the last one, at most 5 per user per second (220 ms between edges, coalesced to the latest state), a start repeated every 3 s while speaking, no ring for a self-muted or deafened user. Names are the stage 9 guild display name (nickname, global name, username, never an npub), avatars the guild avatar then the user avatar, https only. Everything goes through the relay gate and the host budget; edges are ephemeral and expire after 5 s in the queue. Only humans in the channel the bridge serves have speaking edges (the bridge only receives audio there); other bridged channels still get rosters. VOICE_GUESTS=false turns it off. Health guests {state, present, edgesSent, rostersSent, publishFailures}; metrics guests_*. Witness: npm run guests:witness (offline: the schema doc's own parsers accept the bridge's events, and 3 users flapping for 6 s never exceed 5 edges per second per user and end with no ring left on); npm run guests:witness -- watch <seconds> only listens to the relays and prints what the bridge published for the live room (sends nothing).

Webhook posts for Zellous to Discord chat (stage 9b, 2026-11-30): the bot has Administrator in the guild (so Manage Webhooks; checked through the REST member and role permissions), and the bridge posts each Zellous message through a bridge-owned channel webhook named "Zellous bridge" (src/live/webhooks.ts): username the Zellous display name (nickname, name, display_name, username, short npub), avatar_url the nick avatar then the kind 0 picture when it is https and at most 1900 characters with no whitespace, quotes, angle brackets, parentheses or backslash (the rule in docs-profile-names.md) (otherwise the webhook default), content the bare message, allowed_mentions parse none. The webhook per channel is found among the channel's webhooks owned by the bot or created on first use; its id and token live only in memory (nothing is written to disk, logged or put in a health field; errors are scrubbed of ids and tokens). Fallback to the old "[name] text" post from the bot happens when the webhook call fails (the channel is then blocked for 10 minutes), when the name is empty or contains discord or clyde (Discord refuses those webhook names), and for replies and edits (webhooks cannot reference a message). Echo guard: the Discord id of every webhook post is remembered and gateway messages whose webhook id is one of the bridge's are ignored. DISCORD_WEBHOOKS=false turns it off; health webhooks {enabled, sent, fallbacks, failures, lastError} and metrics webhook_*. Witnesses read the messages back through Discord REST: scripts/lib/attribution.mjs accepts either form (webhook author name plus bare content, or the prefix), and profile:witness with WEBHOOK_REQUIRED=1 demands the webhook form, the avatar for authors with a picture, exactly one copy in Discord and exactly one copy on the relays (no echo).

Slash commands (all answers private to the caller unless noted): /sb help; /sb list [page], 20 clips a page by name, restricted ones marked, an author prefix only where two clips share a name; /sb play, which answers at once ("thinking") and then reports, and posts one public line "played <name>" without pinging anyone; autocomplete shows "name · length" and fills in the name; an unknown clip gets the closest names; /sb stop cuts the clip off; /radio status shows the station of the served room, on or off, its state and the last error with addresses removed. npm run sb-commands:witness checks the registration on the live guild and runs the handlers against the live relays without posting or playing; it cannot press a command as a Discord user. /sb list and /sb play <clip> work for a human sitting in the bridged, served voice channel, for clips whose allow is "all". Health soundboard.registration says whether Discord accepted the command; a 403 means the bot invite lacks the applications.commands scope (re-invite with that scope). Without a decoder, play answers that ffmpeg is not installed. Metrics sb_plays, sb_refusals, sb_errors. Witness: npm run sb:witness.

### Voice-guests heartbeat (added 2026-11-30)

The guests publisher republishes the roster of every served voice room with guests every 45 s (GUESTS_HEARTBEAT_MS) and of every empty one every 10 minutes (GUESTS_EMPTY_HEARTBEAT_MS; a client treats a roster older than 120 s as no guests, which is the same thing), publishes at once on any change, and publishes one roster per room within seconds of start. Before this the heartbeat timer ran only while a room had guests and a roster went out only on a change, so after a restart an empty room published nothing and the last empty roster aged without refresh (found 2026-11-30: newest roster 17:58:31Z, none after the 18:50 restart). /health guests shows rooms, lastRosterAt, lastRosterRoom, lastRosterAgeMs and heartbeatMs; /metrics has zdb_guests_rooms and zdb_guests_roster_age_seconds. When any roster is more than 90 s past its own heartbeat while guests are enabled the service republishes every room and logs "guest roster stale, republishing", and the alert guests_roster_stale fires (delivered as a GitHub issue by scripts/alert-issues.mjs, section 13). Witness: npm run guests:witness -- watch 100 on an idle room shows a roster event for each room with guests about every 45 s.

### Speaking-edge bursts (added 2026-12-01)

The zellous page watcher saw about 50 alternating start and stop edges for one user arrive 1 ms apart at 10:04:49Z. The bridge did not publish them then: /health guests.edgesSent stayed at 48 from 10:04:35Z to 10:05:35Z, and stored edges on the relays carry ms tags at least 260 ms apart (at most 2 per user-second). relay.nostr.net and nostr.sathoarder.com keep kind 20043 events although the kind is ephemeral and send the stored ones back to a new subscriber in one burst; the page watcher's subscription replays them. Bridge-side hardening: the publisher refuses a sixth edge for a user inside a rolling second (metric zdb_guests_edges_dropped_total), the publish gate coalesces queued edges to the latest state per user and room and drops queued ephemeral events older than 5 s, and every edge carries an NIP-40 expiration tag (ms/1000 plus 10 s) so relays that honour it discard stored edges. A client should subscribe with since set to now and apply the schema's own staleness rules (drop edges whose ms is older than a few seconds). npm run guests:witness -- watch N now prints every roster (with room id) and edge (with room, user, state, ms, arrival lag, relay, expiration) once per event id, and fails if more than 5 edges per user-second were published or an edge older than 5 s arrives.

### Mute, deafen, move and leave on the roster (added 2026-12-01)

src/guests/voice-state.ts maps every discord.js VoiceStateUpdate (all updates reach it, not only channel changes) to the roster: userId from state.id, channelId from the new state (null is a leave), selfMute is selfMute or serverMute, selfDeaf is selfDeaf or serverDeaf, and the name and avatar hint from member.nickname, member.avatar and user.globalName, username and avatar (the guest name is the guild nickname, else global name, else username). Bot users are ignored. A change republishes the roster of the affected rooms after the 400 ms debounce; the 45 s heartbeat only refreshes. A mute or deafen while speaking sends a stop edge and a muted user never starts a ring; a move to an unbridged channel removes the guest. npm run guests:probe (window A) runs these paths on a local in-process relay with mocked Discord voice states: join, self-mute, unmute, self-deafen, undeafen, server mute and unmute, mute while speaking, move between bridged channels, move to an unbridged channel, rejoin and leave, reading the roster events back from the relay (each within about 405 ms).

## 15. Audio quality and settings (added 2026-12-01)

Owner direction: maximise audio quality and let users tweak any audio parameter. Every parameter below is a validated setting (type, range, enum, cross rules) with a default, readable and changeable at runtime, persisted, resettable, and shown in /health (audioSettings) and /metrics (zdb_audio_setting_*).

**Where the settings come from, highest first.** A runtime change (stored in data/audio-settings.json at mode 600, only the keys that differ from the baseline, included in backups), then the environment (AUDIO_<NAME> variables listed below; VOICE_AGC_TARGET_RMS and VOICE_AGC_MAX_GAIN still set the baseline of agcTargetRms and agcMaxGain), then the default. An invalid environment value stops the service at start with the variable named.

**Control surface and why.** A localhost-only HTTP endpoint on the existing health port: GET /audio-settings (current values, baselines, sources, ranges, effective bitrates), POST /audio-settings with {"set":{"opusComplexity":8}} (all values are validated first and nothing is applied if any is bad; 400 lists every error) and POST /audio-settings/reset with {"keys":["radioGain"]} or {} for everything. It needs the HEALTH_AUTH_TOKEN bearer token when one is set and otherwise accepts loopback peers only, the same rule as /voice-proof. Changes reach the running encoders, mixers and limiters on their next 20 ms tick with no restart (the encoder is rebuilt only when opusApplication changes; radioResampler applies to the next radio stream start; clip limits apply to the next clip). Why not an admin Zellous event: a signed relay event needs role verification, travels through the shared relay budget, can be replayed or delayed by relays, and would let any admin degrade quality for the room without the operator seeing it; the endpoint is instant, offline-safe, audited by /health and does not spend relay budget. A read-only Zellous view of the values can be added later as an owner-signed event if the client wants to show them. Examples: curl -s localhost:8789/audio-settings; curl -s -XPOST localhost:8789/audio-settings -d '{"set":{"opusBitrateZellousToDiscord":96000,"outputGainDbZellousToDiscord":3}}'; curl -s -XPOST localhost:8789/audio-settings/reset -d '{}'.

**Encoder.** Both directions encode in one place (the mixer): 48 kHz native with no resampling, stereo, 20 ms frames, complexity 10, in-band FEC planned for 5 % loss, no DTX, variable bitrate constrained to the target. The frame size is fixed at 20 ms: Discord's voice transport and the WebRTC session to Zellous both run 20 ms packets, so it is shown in /health (audioSettings.frameMs) but not a setting. The bitrate follows the Discord bitrate limit read from REST: the guild's premium tier maximum (96000, 128000, 256000 or 384000; this guild is tier 1, so 128000), not the lower value a channel is set to (the served channel is set to 15500 and the others to 16000 and 64000, which would sound far worse); /health shows both (discordChannelBitrate, discordBitrateLimit) and the effective bitrate per direction. The owner can raise a channel's own bitrate in Discord up to the tier limit; the bridge never edits channels. Unconstrained VBR was measured at about 1.3 times its target on complex audio, which would exceed the limit, so constrained VBR is the default.

**Measured effect (npm run audio:quality, offline on the exact encoder code path, no tone in any live room).** No recorded human speech exists on this host and the harness never takes audio from the live room, so the two samples are synthetic: a formant speech-like signal and a chord-and-hat music-like signal, 12 s each; rerun with --wav <16 bit 48 kHz file> on a real recording. Waveform SNR is a weak guide for a perceptual codec, so the log-spectral distance (mean absolute dB difference over seven bands) is reported too. Speech-like, before (opusscript defaults, actual 88.7 kbit/s): SNR 9.12 dB, distance 5.15 dB; 64 kbit/s constrained: 6.34 dB, 6.32 dB; 128 kbit/s constrained (actual 113): 10.88 dB, 5.57 dB; 256 kbit/s: 16.65 dB, 5.04 dB. Music-like, before (actual 99.5): SNR 23.08 dB, distance 1.52 dB; 64 kbit/s: 18.47 dB, 2.11 dB; 128 kbit/s (actual 128.7): 23.57 dB, 1.44 dB; 192: 25.29 dB, 1.19 dB; 256: 25.90 dB, 1.07 dB. Reading: at the old unconstrained rate the codec was already decent; honouring a 64 kbit/s limit would have cost about 4.6 dB on music, which is why the limit is the tier maximum; at 128 kbit/s the music SNR rises by about 0.5 dB and the distance falls slightly, and each doubling above that buys 1 to 3 dB. In-band FEC at 5 % planned loss costs about 0.5 to 1.3 dB at a fixed rate in exchange for recovery of lost packets: turn it off (opusFec false, opusPacketLossPct 0) on a clean network. Complexity 5 and 10 are within noise on these samples and both encode in under 1 ms per 20 ms frame, so 10 is kept. Limiting the bandwidth to 8 kHz removes the top of the spectrum (distance 21 dB above 8 kHz) and is only a bandwidth saver.

| Setting | Environment | Default | Range | Group | Meaning |
|---|---|---|---|---|---|
| opusBitrateDiscordToZellous | AUDIO_OPUS_BITRATE_DISCORD_TO_ZELLOUS | 0 | 0 (follow) or 6000 to 510000 bit/s | opus | Opus bitrate of the mix sent to Zellous; 0 follows the Discord bitrate limit read from REST (the guild tier maximum: 96000, 128000, 256000 or 384000; 96000 when unknown) |
| opusBitrateZellousToDiscord | AUDIO_OPUS_BITRATE_ZELLOUS_TO_DISCORD | 0 | 0 (follow) or 6000 to 510000 bit/s | opus | Opus bitrate of the mix sent to Discord; 0 follows the Discord bitrate limit read from REST (the guild tier maximum), not the lower value a channel is currently set to |
| opusComplexity | AUDIO_OPUS_COMPLEXITY | 10 | 0 to 10 | opus | encoder complexity, 10 is the best quality |
| opusStereo | AUDIO_OPUS_STEREO | true | true or false | opus | stereo output; off forces the encoder to mono (a room quality policy can override it) |
| roomPolicyApplyTo | AUDIO_ROOM_POLICY_APPLY_TO | zellous | zellous, both, off | opus | which mix a Zellous room quality policy from the owner or an admin applies to: zellous is the mix sent into the Zellous room, both adds the mix sent to Discord, off ignores policies |
| opusFec | AUDIO_OPUS_FEC | true | true or false | opus | in-band forward error correction |
| opusPacketLossPct | AUDIO_OPUS_PACKET_LOSS_PCT | 5 | 0 to 100 % | opus | expected packet loss the encoder plans for; FEC only spends bits when this is above 0 |
| opusDtx | AUDIO_OPUS_DTX | false | true or false | opus | discontinuous transmission, off keeps a steady stream |
| opusVbr | AUDIO_OPUS_VBR | true | true or false | opus | variable bitrate; off gives constant bitrate |
| opusConstrainedVbr | AUDIO_OPUS_CONSTRAINED_VBR | true | true or false | opus | keep the variable bitrate at or under the target, which is the Discord channel bitrate by default; off lets quality peaks borrow bits and measured about 1.3 times the target on complex audio |
| opusSignal | AUDIO_OPUS_SIGNAL | auto | auto, voice, music | opus | signal type hint to the encoder |
| opusBandwidth | AUDIO_OPUS_BANDWIDTH | full | narrow, medium, wide, superwide, full | opus | highest audio bandwidth: narrow 4 kHz, medium 6, wide 8, superwide 12, full 20 kHz |
| opusApplication | AUDIO_OPUS_APPLICATION | audio | audio, voip, lowdelay | opus | encoder application, changing it recreates the encoder |
| queueFrames | AUDIO_QUEUE_FRAMES | 12 | 2 to 100 20 ms frames | mix | most decoded audio queued per source before the oldest is dropped (the jitter buffer ceiling) |
| prebufferFrames | AUDIO_PREBUFFER_FRAMES | 0 | 0 to 20 20 ms frames | mix | frames a source must have queued before it is mixed, rebuilt after every underrun; trades delay for smoothness |
| outputGainDbDiscordToZellous | AUDIO_OUTPUT_GAIN_DB_DISCORD_TO_ZELLOUS | 0 | -24 to 24 dB | mix | master gain on the mix sent to Zellous, before the limiter |
| outputGainDbZellousToDiscord | AUDIO_OUTPUT_GAIN_DB_ZELLOUS_TO_DISCORD | 0 | -24 to 24 dB | mix | master gain on the mix sent to Discord, before the limiter |
| limiterKnee | AUDIO_LIMITER_KNEE | 24000 | 1000 to 32767 sample | limiter | level where the soft limiter begins |
| limiterCeiling | AUDIO_LIMITER_CEILING | 28000 | 1000 to 32767 sample | limiter | level the limiter holds the mix under |
| limiterOutput | AUDIO_LIMITER_OUTPUT | 30800 | 1000 to 32767 sample | limiter | hard output limit after the limiter |
| agcTargetRms | AUDIO_AGC_TARGET_RMS | 4500 | 0 to 12000 rms | makeup | makeup gain target for Discord speech sent to Zellous; 0 turns it off |
| agcGateRms | AUDIO_AGC_GATE_RMS | 400 | 0 to 4000 rms | makeup | frames quieter than this are not boosted |
| agcMaxGain | AUDIO_AGC_MAX_GAIN | 3 | 1 to 16 x | makeup | largest makeup gain |
| radioGain | AUDIO_RADIO_GAIN | 1 | 0 to 4 x | radio | bridge side multiplier on the radio volume the owner signed |
| radioResampler | AUDIO_RADIO_RESAMPLER | swr | swr, soxr | radio | ffmpeg resampler for radio audio, soxr is the higher quality one |
| joinChime | AUDIO_JOIN_CHIME | false | true or false | soundboard | short two note chime into the bridged voice channel when someone joins or leaves |
| clipGain | AUDIO_CLIP_GAIN | 1 | 0 to 4 x | soundboard | bridge side multiplier on the volume of every /sb clip |
| clipMaxMs | AUDIO_CLIP_MAX_MS | 15000 | 1000 to 120000 ms | soundboard | longest /sb clip decoded |
| clipMaxBytes | AUDIO_CLIP_MAX_BYTES | 1048576 | 65536 to 16777216 bytes | soundboard | largest /sb clip blob fetched |

Radio and /sb: radioGain and clipGain multiply the volume that was signed on the radio config or stored on the clip, are applied before the mixer, and anything they push over full scale is caught by the limiter. clipMaxMs and clipMaxBytes replace the fixed 15 s and 1 MiB clip limits. radioResampler soxr switches the ffmpeg resampler for radio audio to soxr with precision 28 (the static ffmpeg has libsoxr); stream defaults and the signed volume range (0.05 to 1 for clips, 0 to 1 for radio) are the schema's and are not changed here.

**Room quality policy (added 2026-12-01).** The bridge honours the Zellous room quality policy of the room it is in. Source of truth: wireweave src/voice-quality.js at pin d9dd425 (there is no prose doc). Event: kind 30078, tags [["d","zellous-voice-quality:<roomId>"],["s","<serverId>"]], content {"v":1,"bitrateKbps":8..510,"stereo":bool,"fec":bool,"ts":ms} or {"v":1,"clear":true,"ts":ms}; roomId is the same zellous-prefixed voice room id used for guests and radio. Signer rule (same as radio): the server owner or an admin of the roles event (rank 3 or more); mods and editors are ignored. The newest created_at among authorised signers wins, ties go to the larger pubkey, an event more than 300 s in the future is rejected, a bad signature, an unknown room, a wrong s tag or malformed content is rejected and a later invalid event never erases the same signer's earlier valid one (src/voice/quality-policy.ts; events are kept and re-judged when roles change). A clear event, or no policy, falls back to the config values above. The policy applies to the mix the bridge sends into the Zellous room (roomPolicyApplyTo zellous, the default); both adds the mix sent to Discord and off ignores policies. It sets the encoder bitrate (clamped into the validated 6000 to 510000 bit/s), mono when stereo is false (the encoder is forced to one channel), and in-band FEC. The limiter is not part of the schema and stays a config value. /health audioSettings.effective shows bitrate, forceMono and fec per direction with their source (policy, setting, discord-limit or default), audioSettings.policy the applied policy with signer and time, audioSettings.roomPolicy the room, rejected reasons and counts; /metrics has zdb_audio_policy_active, zdb_audio_policy_bitrate_kbps, zdb_audio_policy_stereo, zdb_audio_policy_fec, zdb_audio_policy_events_rejected and zdb_audio_effective_*. Witness: npm run quality:probe (window A) runs owner, admin, moderator and stranger signers, older, future-dated, malformed and clear events, a role demotion, applyTo both and off, a room without a policy and a real mixer encoder on a local relay with throwaway keys.

### Empty guests roster: diagnosis and the voice state cache (added 2026-12-01)

Case 2026-12-01 13:04Z to 13:25Z: the owner said they were in Discord voice and every roster stayed empty. Findings: the guild has exactly three voice-capable channels (the-room-inside-the-room-inside 1070605940530880562, sleep-dungeon-do-not-disturb 1283057471031738379, the-room-inside-the-room-inside-the-room-inside 1554075312499859496, all type 2 under category 863839538966298654) and all three are mapped to Zellous voice rooms; there is no stage, AFK or forum voice channel (afk_channel_id is null, channel type counts 0:10, 2:3, 4:4, 15:4). An independent gateway session with the same bot (intents guilds and voice states) at 13:25:12Z read 0 voice states in all three channels and saw no voiceStateUpdate in 20 s; the live service showed humans 0, no voice session and no voice join in its log from the 12:44Z start to 13:25Z, and REST had no voice state for the earlier guest user (404). The empty rosters were therefore correct: nobody was in a Discord voice channel during the watch (a Zellous-side voice room is not a Discord guest). The log of that process shows no channel for the owner because no voice join happened; the earlier session of 10:04Z to 11:20Z had the owner (Discord user 491339737274253346) in the-room-inside-the-room-inside (channel 1070605940530880562, room zellousa73bcef7c792d36d).

Hardening added for the cases that could hide a member: the service reconciles the guests roster against the gateway voice state cache every 15 s (joins a human the feed missed, fixes drifted mute and deaf flags, removes a missed leave; each correction is counted as zdb_guests_reconcile_joined, _left and _changed and logged as a warning, so a non-zero count means the update feed lost an event); a voice state whose member is not cached is fetched by REST before the guest is shown, so a bot is never shown as a guest and a name is not lost (zdb_voice_member_fetches); guests also work for stage channels that are bridged. Visibility: /health voiceStates lists every voice-capable channel with id, name, type, mapped, humans, bots, unknown members and each member (id, bot, mute, deaf, memberKnown), the number of voice state updates seen, the time of the last one and the reconcile corrections; /metrics has zdb_voice_humans_seen, zdb_voice_bots_seen, zdb_voice_unknown_members_seen, zdb_voice_state_cache_size, zdb_voice_state_updates, zdb_voice_state_update_age_seconds and per channel zdb_voice_humans_seen_channel_<id> and zdb_voice_bots_seen_channel_<id>. To check by hand: read /health voiceStates, then compare with an independent gateway session (guilds and voice states intents) or ask the user for the channel name.

## 15a. The bridge as Zellous room hub: limits (added 2026-12-02)

The bridge is normally the hub of a bridged voice room. Unlike a browser hub it forwards what it receives without re-encoding. /health `limits` states what that means, and /metrics zdb_voice_hub_* counts it.

| What | Through the bridge hub |
|---|---|
| Zellous audio between people | forwarded unchanged, up to the Opus maximum of 510 kbps; the hub advertises 510 so clients do not show a lower ceiling |
| Room quality policy from the owner or an admin | applied at the source: the bridge's offers carry maxaveragebitrate and a b=AS line, so each sender stays under it |
| Packet length, DTX and constant bitrate chosen by a listener | not applied: packets are forwarded as sent, 20 ms towards the bridge |
| Camera and screen share between people | forwarded unchanged, VP8 only; the sender's size, frame rate and bitrate cap are what viewers receive; there is no hub video cap |
| Another codec chosen by a sender | not possible; the client says so |
| Low data video asked by a viewer | passed to the sender only while every viewer of that sender asks |
| Full video asked by a viewer | passed to the sender when any viewer of that sender asks, so the sender keeps its resolution |
| Someone joining while a camera is on | the bridge asks the sender for a keyframe |
| Shared screen sound | the sender mixes it into their voice, so people in Zellous and in Discord hear it; muting the microphone mutes it too (live pin 5deffce) |
| A peer that sends nothing or never connects while its presence stays fresh | the bridge rebuilds that one connection (silent after 9 s, never connected after 15 s, backing off to once a minute); a muted peer keeps sending and is left alone; zdb_voice_dead_peer_rebuilds_total counts them and npm run z2d:probe proves rejoins on a throwaway server |
| Nobody in a bridged room | /health says hub idle and states what the bridge does as hub |
| Discord | audio only: no camera, no screen picture. Sent at the guild's maximum bitrate, stereo, 20 ms |
| Another browser is the hub | that hub decides; the bridge asks it for small video because it shows none |

/health is local to the bridge host (HEALTH_HOST), so a browser cannot read it; the client learns the audio ceiling from the hub quality in voice presence.

The voice library offers an edited description on every negotiation and the media library accepts only its own offer locally, so the bridge applies its own and sends the edited one. Before 2026-12-02 every renegotiation failed and two Zellous people in a bridged room did not receive each other.

Browsers cannot read /health, so the same limits are published per voice room as an owner-signed event (docs/PROTOCOL.md, "Bridge voice limits published to the room"); /health roomLimits counts publishes and failures, and npm run dogfood reads the event back from the relays.

Witness: npm run av:witness, also part of window A (isolated local relay, two to three headless Chromium browsers with a fake camera and microphone; needs chromium; runs with --no-sandbox and loads only its own local page). It never touches the live room.

## 15b. Voice moderation (added 2026-12-03)

The Zellous app enforces moderation in each client. The bridge now enforces it too, so an app that ignores it is not heard on Discord.

Who may moderate is decided by the pinned client's own rule (wireweave bans._mayModerate with the signed zellous-roles event). Since pin dfc2074: the server owner against anyone else; an admin against anyone who is not an admin or the owner; a moderator against ordinary members, for server mute, deafen, move, disconnect and timeout but not ban or unban. The client's server kick (zellous-srvkick, which also sends a disconnect) is honoured only through that disconnect, since a kicked member may join again; moderator-set nicknames are applied to names shown in Discord (below).

**Moderator nicknames (added 2026-12-03).** A nickname set by the owner, an admin or a moderator (zellous-modnick, by the client's rule) is the author name in Discord, also for someone with no profile. The later of it and the person's own server nickname wins; clearing it returns the profile name. The bridge watches these live on its dedicated moderation connections (src/live/moderator-nicks.ts); the person's own nickname change can still take up to ten minutes to be noticed. Messages already in Discord keep the name they were sent with. Witness: npm run moderator-nick:witness (local relay).

| Aimed at a Zellous user | What the bridge does |
| --- | --- |
| server mute | their audio is not sent to Discord and the bridge hub does not relay it |
| server deafen | the bridge sends them no audio, own mix or relayed |
| disconnect, or move to another room | both of the above until they leave or join again |
| ban, timeout | both of the above until lifted or expired |

Aimed at the bridge itself: server mute stops Discord audio entering the room, server deafen stops room audio entering Discord, disconnect, move, ban and timeout make it leave and stay out until that room empties. It never follows a move.

Discord users cannot be moderated from Zellous. Actions aimed at a guest id or at a guest's bridged chat identity change nothing, are listed under discordGuests.aimedAt in the room limits, and the bridge never calls Discord's mute, deafen, move or disconnect API.

Limits: when another peer is the room hub, a deafened Zellous user hears the bridge through that peer and the bridge cannot cut it. A newly seen speaker is held until the relays answer the moderation query, at most 1.5 s. If no relay delivers a moderation event the bridge cannot know about it.

Where to look: /health voiceModeration, /health voiceActivity.zellousToDiscord=ZELLOUS_SPEAKER_MODERATED, /metrics zdb_voice_moderation_*, the moderation section of the room limits event (d zellous-voice-bridge-limits:roomId), and the log line "zellous voice moderation". Witness: npm run moderation:witness (throwaway server on a local relay, two headless browsers with fake microphones; nothing touches the live room or Discord).

Text (added 2026-12-03): a banned or timed-out Zellous user's messages, edits, reactions, forum posts, forum replies and typing do not reach Discord. Their deletions and removed reactions still do, because those take content away. Copies already in Discord from before the ban stay there. The signer rule is the same (so a moderator's timeout counts and a moderator's ban does not).

**Voice presence (added 2026-12-03).** A banned, timed-out, disconnected or moved person's voice heartbeat no longer brings a pool bot into the Discord channel or keeps it there (src/voice/admission.ts). The bridge asks about each person whose presence it sees, on the same dedicated relay connections, and rechecks twice a second: a ban releases the bot, lifting it or the end of a timeout brings it back while they are still there, and a disconnected person comes back by joining again. A server mute or deafen does not release the bot. As on the text path, if the relays do not answer in time the person is served. /health voicePresenceModeration lists who is currently not served; metrics bridge_moderation_voice_presence_refused and _held. Witness: npm run presence-moderation:witness (local relay, real adapter and voice reflection, the Discord pool replaced by a recorder). Before a first message from an author is forwarded, the bridge waits until every connected relay has answered the ban and timeout question, or three have and one more second passed, at most 3 s (8 s in the first 30 s after a start). The question has its own relay connections so name lookups cannot crowd it out. If fewer than three answer in time the message goes through and zdb_bridge_moderation_text_unanswered counts it. A first typing signal from a not yet checked author is dropped. Where to look: /health textModeration and the log line "zellous content withheld from discord". Witness: npm run text-moderation:witness (local relay, throwaway keys, Discord calls recorded and never sent).

Restart resume (2026-12-04): the client library dates its replaceable voice events one second after the previous one when it publishes faster than once a second, so a busy bridge runs 23 to 25 s ahead of the clock. A restarted process starts at the clock again and relays drop its presence and offers as older than what they hold. The bridge now keeps the last stamp in data/voice-stamp and continues after it (src/voice/stamp-floor.ts), and waits for its relays before joining a room (src/voice/relays-open.ts: all open, or the quorum after 1.5 s, at most 5 s) because a join published with no relay open reaches only the first one. restart:resume requires a later session start and a join announcement and prints how far ahead the old process was (session.ahead).

## 16. Message fidelity

What a user sees, both directions:

| Behaviour | What crosses |
|---|---|
| Discord attachment, sticker or embed with no text | the URLs (embed title and description when there is no URL) as the Zellous text, with the first image, video or audio as an imeta tag so the client shows it inline. Discord signs attachment URLs and they expire after about a day; the bridge does not rehost files |
| Zellous image or file | its imeta URL is appended to the Discord text when the text does not already contain it |
| Discord reply | a Zellous reply tag onto the bridged parent; when the parent was never bridged, a first line "↪ replying to name: excerpt" |
| Zellous reply | a small quote line with the parent's name, excerpt and a jump link (webhooks cannot send a native Discord reply) |
| Discord edit | a Zellous edit of the bridged message (wireweave edit tag, original place and time, old event deleted with the reason "replaced by an edit"), shown by the client as edited; an edit of a message bridged before pairing existed arrives as a new message marked "(edited)" |
| Zellous edit | the same Discord message is edited in place; extra parts of a long message are added or removed; only the author's own edit counts. The bridge keeps its own delivery status, so wireweave's saved-resend outbox is switched off |
| Bulk delete and reaction clears | a Discord bulk delete (purge tools, a ban that removes recent messages) removes every bridged copy, one deletion per author naming up to 100 messages; a delete that arrives while the message is still being bridged keeps it out (the last 5000 deleted ids are remembered until restart); "remove all reactions" and "remove one emoji" remove the reactions Discord people added (reactions Zellous people added stay in Zellous). Deleting a thread removes its mirrored lines and its notices, and deleting a forum post or reply removes the Zellous copies, signed with their author's derived key; the ids needed are kept in data/removal-index.jsonl (mode 600, ids only: Discord message and author, Zellous event, channel or thread, time; 90 days or the newest 50,000; in the backup), which also lets any Discord message that old be removed after its pairing left the newest 5000. Thread and forum copies made before 2026-12-04 stay. Limit: the Zellous client's forum view does not read deletions (wireweave forum.js), so a forum copy leaves the relays that honour deletion but a client that holds it, or a relay that kept it, still shows it. Witness npm run removal:witness |
| Delete | Discord delete removes the Zellous copy (a moderator delete of a Zellous message is signed by the owner key); a Zellous delete signed by the author or the owner removes the Discord message and every part of it |
| Discord mentions, channels, roles, custom emoji, commands, timestamps | readable text (@name, #channel, @role, :emoji:, /command, UTC time) |
| Discord member mention | @server-display-name plus the mention tag ["p", pubkey, "", "mention", name] (format: wireweave docs-mentions.md, wireweave 9b62001) for that member's bridged identity and for a linked Zellous account; the member's kind 0 profile is published so the client can name it. A reply to a Zellous message carries a plain p tag for its author, which is not a mention. Authors are no longer p-tagged on their own messages |
| Zellous @name | a real ping when the name is a member's server display name, global name or username, matched longest first (names may contain spaces), case-insensitive, ending at a space or punctuation. A mention tag for a bridged identity or linked account pings that member (added at the end when the text lacks the name, except in replies) and settles a name two members share; a mention tag naming any other Zellous pubkey keeps that name plain even if a member shares it; p tags without the mention marker are ignored. Ambiguous and unknown names, @everyone, @here, roles, typed raw ids and text inside code or links never ping; at most 20 pings a message; allowed_mentions lists only the matched members |
| BRIDGE_MENTION_MAP | optional, comma separated: alias=discordUserId adds an extra @alias; zellousPubkeyHex=discordUserId links a Zellous account to a Discord user in both directions |
| Reactions | both directions, additions and removals; custom emoji keep name and id (NIP-30 emoji tag). The Zellous client shows one reaction per user per message and does not yet apply another user's removal (client side) |
| Long Zellous text | split under 2000 characters on a line or word boundary |
| Bridging failed | a ⚠️ reaction on the author's own message, on the side it came from |
| Pins, and new, archived and locked public threads | one short notice in the bridged parent channel; private threads get none |
| Discord messages posted while the bridge is down or its gateway session is lost | fetched on the next ready, in order and once, reaching back at most 15 minutes and 50 messages per channel (data/discord-alive.json holds the last live time; /metrics bridge_missed_messages_recovered). Edits, deletes and reactions made during the gap are replayed too: the newest 100 messages of each bridged channel and open public thread are compared with what was bridged (a delete is replayed only after Discord confirms the message is unknown; 20 deletes at once and the rest 20 a minute, shown in /health missedDeletions and zdb_bridge_missed_deletions_left, five tries each before one counts as abandoned; the list is rebuilt at the next start; at most 40 reaction changes a start), and Zellous reactions and deletions of the last 15 minutes are re-read. Witness npm run catchup:witness, which restarts the live service |
| Direct messages | not bridged. A Discord member who messages the bot gets one hint a day saying so; the text is neither forwarded nor stored. Every bridged Discord profile in Zellous says in its about line that direct messages to it are not delivered |
| A short loss of every relay | a Discord message no relay accepted is tried again after 4 and 15 seconds; only then does it get the ⚠️ mark |
| Zellous threads | a thread any Zellous member starts under a bridged text channel is read from its own root; its messages show in the Discord channel marked 🧵 with the thread name, and a Discord reply to one goes back into the thread. No Discord channel or thread is created for it. Witness npm run thread:witness |
| A message that did not cross | the author gets the ⚠️ mark and a reply saying what did not arrive and what to do (edit it to retry, or send it again), at most one a minute per channel. A successful retry from Discord removes the mark and the reply. Witness npm run comforts:witness (the Zellous side fails for real against a mapped room whose Discord channel is gone) |
| Finding Zellous from Discord | the pinned welcome, /sb help, an empty soundboard and /radio status carry the link that opens this server in Zellous. A changed welcome text is edited into the existing pin, never posted again |
| Dogfood pass | npm run dogfood times 22 user steps on the live path; the ranked ledger is docs/DOGFOOD.md |
| Typing indicators | both ways in bridged text channels: a Discord member types and Zellous shows that member (their derived key) as typing; a Zellous member types and the bridge bot shows as typing in the Discord channel (a bot cannot type under another name), at most once in 8 s per channel. Nothing is written to the ledger. Witness npm run dogfood |
| Threads of a bridged text or announcement channel | public, unlocked threads are mirrored into the parent channel in Zellous as "🧵 thread name: text" with a link back, signed by the author; edits, deletes and reactions follow, and a Zellous reply, edit, delete or reaction on such a line goes into the thread. Private threads, locked threads and threads whose lock state is unknown are never published, and private threads get no notice either. Forum posts cross through the forum bridge. Witness npm run thread:witness |
| Webhooks unavailable or off | a warning in the log and webhooks.mode "degraded-prefix" with a hint in /health. A single message Discord refuses (status 400) posts with the prefix and does not block the channel. Discord refuses webhook names containing discord or clyde, also written with 0 or 1, so they post as dis-cord and cl-yde; a name that is exactly everyone or here gets " (Zellous)" |
| Zellous author name | the name Zellous shows: server nickname, then kind 0 name (display_name, then username as a friendlier last resort). Known names are kept in data/zellous-names.json (mode 600, newest 3000, in the backup) so a restart or a silent relay cannot lose them. Lookups, and the watch for Zellous reactions and deletions, use their own relay connections: some relays cap one connection at about 24 subscriptions and the bridge's long-lived ones fill that, so a lookup on the shared pool could wait unsent (/health relays.requests and relays.lookupRequests show open and waiting requests per relay). A name is looked up as soon as an author is first seen anywhere the bridge watches (chat including history, threads, forum, reactions, deletions, typing, voice presence), at most 4 ahead of time at once. A lookup asks each relay for 3 versions only (relay.snort.social otherwise returns every old version of a profile, up to 5000 for one sender, and verifying them froze the bridge for seconds). If no name has arrived after 150 ms every relay is also asked over a second set of connections, one per relay, kept open (opening new ones for every lookup got the host temporarily blocked by relay.nostr.net). A message waits at most 2.2 s for a first lookup and 0.25 s for a sender already known, found or nameless, then posts with what is known while the lookup carries on; a miss is remembered for 10 s only. Measure with npm run name:speed (live relays, read only, 100 nameless and up to 60 named senders; 2026-12-02: p95 479 ms nameless, 139 ms named, 302 ms and 0 ms for senders seen before; before the change 1210, 6511, 706 and 0 ms). Metrics zdb_zellous_names_recovered_total and _fallback_total, and a warning with each relay's request state, record both outcomes. Witness npm run name:witness (posts four labelled messages and removes them) |
| Zellous author with no name on any relay | "Zellous guest xxxx"; a Discord guest with no avatar gets the Discord default avatar |

The pairing of the two copies of each message is kept in data/message-links.json (mode 600, newest 5000, in the backup). Messages bridged before it existed have no pairing, so editing, deleting, replying or reacting to them does not cross. After a restart the stored Zellous messages replayed by the relays are handled in their own queue, so a new message is not held behind their name lookups; the log line "zellous message backlog handled" gives the count and time. Mentions have their own witness, npm run mentions:witness, which mentions only bot members so nobody is notified. The member list is read over REST (needs the server members intent), cached for 5 minutes. Witness: npm run fidelity:witness posts labelled messages in one bridged channel, checks each row above on the relays and Discord, and removes them.

Test posts can also be named one by one: npm run test-posts:cleanup -- --ids <file> targets only the listed Zellous event ids (each must carry some test marker); the other safeguards, --approved, --apply and --verify work as before.

## 17. Voice and presence feedback

| What a user sees | Behaviour | Setting |
|---|---|---|
| Voice channel status "Bridged to Zellous, N listeners" | set while a pool bot is connected there, N counts the Zellous people in the matching room, checked every second and changed at most every 3 s, cleared when the bot leaves and on a clean stop | BRIDGE_VOICE_STATUS, default true |
| A short notice in the voice channel chat | after 15 s without a working bridge while a Discord person is there, once; a recovery line 5 s after it works again; at most one failure line per 5 minutes per channel; neither crosses to Zellous | BRIDGE_VOICE_NOTICES, default true |
| Join and leave chime | two soft notes into both sides of the bridged room | AUDIO_JOIN_CHIME or /audio-settings joinChime, default false |
| Bot status "Watching Zellous, /sb help" | set at login and kept across reconnects | none |
| Discord custom status | shown as the Zellous presence text (60 characters, unicode emoji kept) of that person's bridged identity, only for people who have already written or reacted across the bridge; statuses already set are sent 30 s after the gateway is ready, later ones as they change; the bridge's own Zellous presence is no longer overwritten by member presence changes | none |
| Welcome message | one pinned message per bridged text or announcement channel that exists on the guild, explaining what crosses, what does not, /sb and /radio; recorded in data/welcome.json (in the backup) so it is never posted twice, even if someone deletes it; if the record is lost, the bot's existing pin is adopted instead of posting again; checked 60 s after start and hourly, one channel every 3 s; witness npm run welcome:witness (read-only); the pin notice for it stays on Discord (a pin by the bridge bot is only mirrored when the pinned message itself crossed) | BRIDGE_WELCOME, default false, switched on for the live service 2026-12-02 at the owner's request: it writes a permanent pinned message into every bridged text channel |

Metrics zdb_voice_feedback_*. Witness: npm run comforts:witness checks the bot status as Discord reports it, sets and clears a labelled voice channel status (confirmed in the audit log), posts a labelled failure and recovery notice and a labelled welcome into one channel each through the same code, puts the bridging-failed warning mark on a labelled message, and removes them. It plays nothing. A real voice failure and a person's custom status changing are not produced by it.

## 18. What crosses: nothing restricted (added 2026-12-03)

A channel crosses in either direction only when both are true: @everyone can view it on Discord (the @everyone role's permission with the channel's own @everyone overwrite applied), and the owner's Zellous channel list carries it without a restricted marker (any value of `restricted` other than absent or false closes it). Either source unread means nothing crosses; at start the bridge waits up to 20 s for both. A thread follows its parent. Not crossing means: no messages, edits, reactions, typing, thread notices, forum posts or replies, voice join in either direction, guest names, welcome pin or channel name in a mention. Deletions still pass. A channel that closes while people are in its voice room releases the pool bot; it is picked up again at the next voice state change after it reopens.

Access is read from Discord at start, every 60 s and within a second of a channel or role change. /health carry lists every channel not carried with its reason (hidden-on-discord, marked-restricted, not-listed, unknown); metrics zdb_bridge_carry_*; the degraded feature channel-carry-unknown means a source has never been read.

The public list holds only what @everyone can view (decision 2026-12-03). Every publisher (discover:publish, snapshot:reconcile, cleanup and both rollbacks) leaves out hidden channels, hidden categories and anything under a hidden channel, keeps the owner's own restricted markers on what remains, and the running bridge never writes a room event for a channel it cannot confirm as public. An unread Discord role or channel list publishes nothing. If a channel becomes hidden after it was listed, /health shows carry.listedHidden, the degraded feature hidden-channel-listed and the alert hidden_channel_listed; npm run discover:publish removes it and npm run hidden:retire -- --apply withdraws the older versions (NIP-09, e and a tags), republishing a newer copy to a relay whose deletion also removed the new one. A channel that becomes public again is listed at the next publish. npm run hidden-list:witness (window B) reads every relay: it fails when the newest list names a channel, category or hidden-only name that @everyone cannot view, or fewer than three relays serve a clean list, and names each relay still serving an old one.

npm run hidden:retract -- --apply withdraws forum posts and replies mirrored from forums that are hidden now, signing kind 5 with each derived author key, and records every relay's answer in data/hidden-retraction.json. Without --apply both tools only print their plan. A deletion is a request: a relay or a reader that kept a copy cannot be made to drop it.

In a guild where @everyone cannot view channels and a verification role can, nothing would cross: that is the closed side of this rule.

## 19. Zellous P1, the bridge half (2026-12-03)

Windows and zellous pushes: window A records the live Pages pin it starts with (data/window-pin.json) and window B on the same tree within three hours counts from that; a window B on its own reads it when it starts. If live:alignment later finds a different pin it reads once more after 90 s; if the page has moved away from a pin that matched at the start, it passes and prints LIVE_ALIGNMENT_MOVED with the command that follows it.

Policy reads: every 20 s the bridge asks every configured relay for the server's policy events; the read is good when a majority (floor(n/2)+1) answered, and the engine's health() grades the age of the last good read: full under 60 s, reduced under 120 s, closed after that or when never read. Zellous staff deletions act on Discord, so they are honoured only while full and otherwise wait for the next good read. Bans, timeouts, mutes and kicks keep their last state while reads fail. /health policyReads shows the grade and how many relays answered; closed is the degraded feature policy-read-stale, alerted after 5 minutes.

A server kick (zellous-srvkick) ends the Zellous voice session that joined at or before it (decide with joinedAt); joining again afterwards is allowed.

Answers: dispatcher's answers-bridge-p1.md. The engine is imported from the pinned wireweave (policy export) and never reimplemented.

| Item | State | Needs from zellous |
|---|---|---|
| carry nothing marked or unknown restricted | built (section 18); the marker the bridge reads and writes is `restricted: true` on the channel list entry | the same field name and isPublic() in the engine, then the bridge calls it for the list half |
| staff deletions | built: a deletion of a Zellous message by someone decide() allows manage-messages in that channel, with the message author as target, removes the Discord copy (so the deleter must outrank the author). The client also lets a legacy owner or admin role delete regardless of rank; the bridge is kept strict on purpose (decided 2026-12-03): it follows decide() only, because a deletion on Discord cannot be undone and the strict answer errs towards keeping the message. Admins and custom roles with the bit; built-in moderators lack it. A Discord original is never deleted from Zellous | nothing |
| timeout and ban for Discord authors | built (see below) | nothing |
| join screening (engine since wireweave 7fbf8ae) | built 2026-12-04 (see "Room rules" below) | nothing more; their admission filter caps at 2000 records |
| slowmode for Discord authors | built (see "Room rules" below) | nothing |
| verification levels (engine since wireweave ccdde0c) | built 2026-12-04: the bridge does the work for Discord authors and demands it of Zellous messages | nothing |
| slowmode for Zellous people | built 2026-12-04 | nothing |
| automod (engine since wireweave 3de75cb) | built 2026-12-04 for rules with action delete or timeout; the bridge never writes automod records, deletions or timeouts itself | nothing; a Zellous client holding automod acts and the bridge honours its deletion and timeout |
| limits event moderation.policy {slowmode, automod, notCarried, pin} | not built | the client accepting it |
| policy health | not built; the engine exports health(lastGoodRead) and quorum since wireweave b9dad1c, so this is the next bridge piece | nothing |

Bridge role switch (built 2026-12-03, wireweave e6e488f). The bridge has two public keys of its own, both derived from the state seed (data/bridge-seed.json, in the backup): the state publishing key and the voice key. /health bridgeRole shows both as npub and hex, their standing (assigned, not-assigned or refused, with the reason), the key that signs now (signingWith role, owner or none) and the bridged voice rooms where policy shuts the voice key out.

| Signed by the role key once assigned | Still signed by the owner key |
|---|---|
| voice limits, Discord guest rosters, speaking marks, the mirrored channel list | Discover listing, the owner channel list, the cleanup, reconcile and marker tools, presence status and failure reactions, a deletion of a Zellous message made by a Discord moderator |

Before join screening is ever turned on: admit the voice bridge key, or the bridge is refused voice-join in every room and Zellous people hear nobody from Discord. Either give the voice npub the Bridge role (step 2 below; a key with a role counts as admitted) or admit it in the client. /health bridgeRole.voice.screening reads off, admitted or voice-key-not-admitted; the last one is the degraded feature bridge-voice-not-admitted (metric zdb_bridge_role_voice_unadmitted) and raises bridge_role_blocked after five minutes.

Owner steps:

1. On the bridge host run `npm run bridge-role:plan`. It reads the relays, signs and publishes nothing, and prints both npubs, which key signs now and after, what each key gains and loses, what is refused now and would be refused after, and the screening state (`--json` for the raw plan).
2. In Zellous as the server owner, right-click (long-press) the server icon, choose "Bridge keys", paste the state publishing npub and press "Give the Bridge role". The voice npub is optional.
3. Run `npm run bridge-role:plan` again: it ends with "Nothing to do: the role key already signs". No restart is needed.

Undo: "Bridge keys", "Remove" beside the key; the bridge falls back to the owner key at once while that key is on the host. The Bridge role replaces any other role the key holds and its everyone permissions with the bridge ones; channel overrides can only take from it.

A refused key (banned, or given the role by anyone but the owner, which clients ignore) is the degraded feature bridge-role-refused; a voice room whose overrides shut the voice key out is bridge-voice-refused; no usable signer at all is bridge-state-unsigned (guests.state waiting-for-bridge-role). Any of these for five minutes raises the alert bridge_role_blocked. Metrics: zdb_bridge_role_signing, zdb_bridge_role_blocked, zdb_bridge_role_refused, zdb_bridge_role_voice_refused_rooms, zdb_bridge_role_signer_switches_total. Witness: `npm run bridge-role:witness` (throwaway server, isolated relay, the pinned client library in a headless browser).

Mirrored channel list (2026-12-04): every list publisher (snapshot:reconcile, discover:publish, cleanup) splits the list (src/live/bridge-list.ts). Discord channels and categories go to zellous-channels-bridge:<server>; the owner list keeps the rules page, restricted entries, voice channels that share a name, and types the bridge list does not accept. The bridge list is published first and must reach the relay quorum before the owner list drops anything. It is signed by the bridge state key once that key holds the Bridge role (an empty owner-signed copy then retires the earlier one) and by the owner key until then. Bridge list entries carry id, name, type, category, parent, position, and since pin b3f48f7 the topic (plain words, at most 300 characters; all topics are left out if the list would pass 48000 bytes) and the age mark; permission overwrites are not published for mirrored channels, a changed topic or age mark reaches Zellous only when a list publisher runs, and the owner cannot mark a mirrored channel restricted from a bridge list entry: hide it on Discord (@everyone view), or put it back on the owner list with the mark. Zellous shows mirrored entries after the owner entries (position plus 10000). snapshot:rollback restores the previous owner list, which wins over the bridge list for the same ids. Check: npm run bridge-list:witness (window B, after snapshot:reconcile).

Before the owner key can leave the host: the Discover listing, deletions and flags are not yet published by a role holder, and list publishing from this host needs the Bridge role assigned. The owner decides whether the key leaves; rotation (section 4) is a separate migration.

Room rules (2026-12-04, both directions, judged by the pinned engine; src/live/room-rules.ts, discord-authors.ts, discord-admission.ts, work.ts):

| Rule | Discord author into Zellous | Zellous author into Discord |
|---|---|---|
| join screening | the bridge signs an admission for the derived key before carrying, with the Bridge role key (or the owner key until the role is given); a key staff refused is never admitted again, and without a key that may admit nothing is carried | messages, edits, reactions, typing, forum posts and voice audio of unadmitted people are not carried; what was sent before screening began still is |
| verification level | the bridge computes the proof of work for each message (a person cannot be asked for it) | a message without the work owed is not carried |
| slowmode | a too-soon message is not carried | judged against the author's previous message, shown or not, as Zellous readers judge it; edits are not posts |
| automod, action delete or timeout | a matching message or edit is not carried | the same |
| automod, action flag | carried | carried |

Live-relay witness: `npm run room-rules:witness` (on demand, not in a window; throwaway server, room and keys on the live relays, a stand-in Discord side, the live service untouched; it asks the relays to delete what it published and prints what each still serves). First passing run 2026-12-04 07:42Z: all seven phases on both sides, including slowmode across a bridge restart and the voice key screening line. The live server had no rules event at 07:32Z, so no rule was on.

Judging waits up to 120 s from start (the engine's closed horizon) for the first policy read; each failed first attempt doubles its wait from 3 s to at most 24 s, and /health policyReads shows firstReadAfterMs and how many relays answered each failed attempt. History: 86 Zellous items were judged against empty rules at the 2026-12-04 06:16Z restart (8 s wait) and 56 at the 08:05Z restart (20 s wait, five 3 s attempts failed). Counts are in /health discordAuthors (with admitted and admissionsFailed) and zellousRules. Turning screening on needs the voice bridge key admitted (the stated step above the owner steps). The slowmode and burst history is kept across a restart in data/bridge-echoes.json (pacing, both directions; written only while slowmode or burst is on, pruned past the 6 h slowmode limit). The bridge does not raise the verification level in a raid and runs no automod of its own.

Discord authors (2026-12-03): each Discord person has a derived bridge key that the engine treats as an ordinary member, so Zellous staff can ban or time out that key. Before carrying, the bridge asks decide() for that key in channel room-<id>: send for messages, edits, typing and forum replies, react for reactions, thread for a new forum post. A refusal (banned, timed out, muted, no permission, not admitted) keeps the item out of Zellous; a refused forum starter keeps the whole thread out for good, and refused messages are not carried later when the ban lifts. Discord deletions and reaction removals from a refused author still cross, because they only take content away. Slowmode (owner rules, per channel) is applied to messages only, with the engine's slowmodeFor(), against the time the bridge publishes (the created_at readers judge): a message sooner than the channel's seconds after that person's previous carried one is held back, and so is a later edit of any held-back message while the bridge runs (the memory of what was held is lost at a restart). Nothing changes on Discord. Until the first good policy read after a start, messages wait up to 8 s; if no read has succeeded by then they are judged on what has arrived and counted (judgedUnread), and afterwards bans and timeouts keep their last state while reads fail. /health discordAuthors shows withheld, byReason and judgedUnread; metrics zdb_bridge_moderation_discord_withheld and zdb_bridge_moderation_discord_judged_unread; the log names the first 8 hex of the derived key, the route and the reason, never the text. To find a person's key, read the author of one of their bridged messages in Zellous and act on it there.

Policy events are read on every bridge relay, which includes the four the client uses for policy (primal, sathoarder, x.kojira.io, nostr.net), on the moderation connections that hold few subscriptions.

Bot keys (2026-12-04, wireweave 7a8c670): a Zellous bot post reaches Discord only if the grant covering that channel at the time of the post says bridge, the engine allows the bot then (nothing posted after the last good policy read while it is stale) and it is within the grant's rate per minute (src/live/room-rules.ts, test/unit/bot-gate.test.ts). Reactions and typing from a bot never cross. The ordinary send decision allows every bot key, so this gate is what holds them back. Refusals appear in /health zellousRules.byReason as bot-not-bridged, bot-not-granted, bot-rate or bot-post-only.

## 20. Linked accounts: Discord bans and timeouts (2026-12-04)

A link says that one Zellous key and one Discord account are the same person. It is one BRIDGE_MENTION_MAP entry whose alias is the key, as 64 hex characters or an npub: `BRIDGE_MENTION_MAP=<key>=<discordUserId>` (comma separated; entries with a plain name as alias only make mentions and restrict nothing).

Who vouches: the person who edits .env, that is the owner. The bridge asks for no proof: a link gives the key and the account nothing they lacked, apart from mentions of that account resolving to that key; its power is to stop that key's crossing while the account is banned or timed out. A wrong link therefore silences the wrong key's crossing or lets the right one through, and nothing else. Where the owner wants proof before adding an entry: ask the person, in Discord, to post a word the owner chose from that Zellous key in a bridged channel; the line arrives in Discord under that key's name, and the bridge log names the key's first eight characters. Compare them with the key the person gave.

While a linked account is timed out or banned, that key's messages, reactions, forum posts, typing, voice audio and voice presence are not carried into Discord. It stays connected in Zellous and still hears Discord. The bridge writes no Zellous moderation record. A kick is not honoured.

Reads: every 60 s by REST for linked ids, plus ban events (GUILD_MODERATION, not privileged) and, with privileged intents on, member updates. Timeouts need no extra permission. Bans need Ban Members on the bot: without it /health shows linkedAccounts.banReads "forbidden", and with at least one linked account the degraded feature linked-bans-need-ban-members. A read that fails keeps the last known state; an account never read refuses nothing and shows linked-bans-unread. With no linked account only the ban permission is probed (one request for one ban, the answer discarded) and nothing degrades.

Owner steps: (1) Server Settings, Roles, the bot's role, switch on Ban Members; (2) add the entries to .env; (3) npm run backup:run, then npm run live:restart; (4) /health linkedAccounts shows accounts, banReads "ok" and who is barred (Discord id and reason).

## 21. /reports (2026-12-04)

Read only list of open Zellous reports for people with Manage Messages, shown only to the person who asked. Design, what is shown and abuse cases: docs/REPORT_QUEUE.md. /health reports counts reads and refusals. Check: npm run sb-commands:witness.

## 22. What is kept on disk, and traffic counters (2026-12-04)

data/bridge-ledger.jsonl holds ids, times, kinds and versions, channel names and topics, and no message text, person's name, avatar, custom status or attachment address (src/ledger-scrub.ts). The service rewrites an older file in place once at start, line for line (/health ledgerHygiene.rewrittenAtStart); other tools that open the ledger never rewrite it, and a probe serve (ZDBRIDGE_PROBE=1, as window serve:check runs) neither rewrites nor repairs the state files it reads. A presence update equal to the last one writes no line. data/message-links.json holds ids, the signing key, the Discord user id and a keyed digest of the text (used only to tell an unchanged edit); the quoted line of a reply is read from the Discord copy when it is not in memory. Backups copy these files, so new backups hold no text; backups made before that were stripped in place with npm run backup:scrub (each one rebuilt beside the original, restored into a scratch directory and compared line by line before it replaces the original; it stops at the first failure and deletes no backup). Check: npm run ledger:text-check (works on a copy, compares every id, time, kind and state map with the original; --clean also fails if any text is found).

/health traffic counts, since start: per relay bytes in and out, events received, events the same relay had already sent (repeats, repeatBytes), events first seen from another relay, REQs, filters and CLOSEs; per subscription name; Discord REST calls by route and gateway events by type. The same totals are in /metrics as zdb_traffic_*.
