# Bridge maturity: baseline (M0)

Measured 2026-12-04 on the live service, before any change of this pass. Nothing here changes a format the Zellous client reads.

## Traffic

Bytes per TCP connection from `ss -tinp`, two samples 659 s apart (20:53 to 21:04Z), no Discord person in voice. A witness window (offline set) ran on the host at the same time, so this is "near idle", not silence.

| Peer | connections | sent KB/min | received KB/min |
|---|---|---|---|
| relay.snort.social | 4 | 11.8 | 122.1 |
| relay.primal.net | 4 | 7.6 | 68.8 |
| relay.nostr.net | 4 | 7.6 | 43.7 |
| nostr.sathoarder.com | 4 | 7.6 | 17.9 |
| x.kojira.io | 4 | 7.6 | 6.4 |
| purplerelay.com (daily capped) | 4 | 2.2 | 1.5 |
| gateway.discord.gg | 2 | 0.1 | 4.1 |
| total | 26 | 44.5 (64 MB/day) | 264.5 (372 MB/day) |

## Relay use and publishing

| Measure | Value |
|---|---|
| connections per relay | 4 (publish and subscribe pools, name lookups) |
| subscriptions on the main request connection | 14 per relay (purplerelay and sathoarder allow 15) |
| events published, last hour, per uncapped relay | 450, of which voice_presence 390, guest_roster 24, voice_limits 18 |
| events published today to relay.primal.net | 11421 |

Filters per subscription, active-minute rates, Discord REST calls and relay message counts are not measured yet: the service has no counters for them. Adding the counters is the first step of M1.

## Process

| Measure | Value |
|---|---|
| CPU | 317 s over 6846 s of uptime (4.6 percent of one core) |
| resident memory | 316 to 374 MB |
| CPU and memory over a whole day | not yet measured |

## State and logs

| File | Size | Note |
|---|---|---|
| data/bridge-ledger.jsonl | 100 MB, 201684 lines, about 12 MB and 25000 lines a day | presence.update 90729 and suppression 96071 lines are 93 percent; one Zellous key and one Discord id produce half the presence lines |
| data/bridge-ledger.jsonl.pre-compact | 36 MB | stale copy of 2026-11-29 |
| backups/ | 261 MB, 14 copies | each carries the ledger |
| data/voice-diag.jsonl, data/tone-bursts.jsonl | 0.9 MB | diagnostics last written 11-28 and 11-29 |
| data/test-posts-backup*.json, data/cleanup-backup.json | 0.7 MB | rollback copies of approved cleanups |
| service log | 787 KB in 103 minutes, about 11 MB a day | 658 KB (84 percent) is one warning, "zellous author has no name on any relay", with a full per-relay dump |

## What the bridge keeps about people

| Store | Data | Kept for | Needed for | Proposal |
|---|---|---|---|---|
| bridge-ledger.jsonl | ids; **message text** in message.create, upsert, delete and correction records; reaction names and avatar links | **no limit** | duplicate suppression and replay need ids and versions, not text | P1: never write text, names or avatars; rewrite the existing file once |
| ledger pre-compact and backups | the same | pre-compact: until deleted; backups: 14 copies | restore | P1 covers new copies; the stale pre-compact file is removed with the rewrite |
| message-links.json | ids, derived or real key, Discord user id, name, message text | newest 5000 pairs | edits, replies, reply excerpts | P2: drop the text of pairs older than 7 days |
| removal-index.jsonl | ids only | 90 days or 50000 | deletion parity D3 | keep |
| forum-map.json | thread, post and reply ids, post author key | no limit | forum pairing | keep, ids only |
| bridge-echoes.json | event and Discord ids | bounded lists | echo suppression | keep |
| zellous-names.json | public profile name, display name, picture link by key | newest 3000 | author names | keep, public data |
| test-posts-backup*.json | signed events with content | no limit | rollback of cleanups done 12-02 and 12-03 | P3: delete after the owner says the rollback is no longer wanted |
| voice-diag.jsonl, tone-bursts.jsonl | peer key prefixes | no limit | old diagnosis | P4: delete |
| service log | key prefixes, channel, thread and bot ids; no message text or names found in metadata keys | current and previous run | operation | keep |

## Ranked reductions

| Rank | Change | Expected effect | Risk |
|---|---|---|---|
| 1 | P1 and no ledger line for a presence update that changes nothing | removes most of 12 MB a day, removes stored message text, shrinks backups and memory | the ledger is the duplicate guard: needs a replay test and a restart witness |
| 2 | shorter no-name warning, once per key per hour | log volume down about 80 percent | none |
| 3 | count relay messages and bytes, filters and Discord REST calls in /metrics | makes 4 and 5 measurable | none |
| 4 | find what snort and primal resend (122 and 69 KB/min received at idle) and narrow filters with since | received bytes down | a missed event if since is too tight |
| 5 | share one connection per relay where the relay's subscription cap allows | fewer connections | the cap of 15 to 20 subscriptions is why there are two sets |
| 6 | fewer voice presence publishes while nobody is in a room | 390 an hour today, most of all publishes | the Zellous client drops presence after 30 s, so the interval cannot change while a person is there |

P3 and P4 delete files: not done without a yes.

## After M1 (live on e7bc4c3, measured 2026-12-05 00:37 to 00:44Z, right after window B)

| Measure | Before | After |
|---|---|---|
| Ledger text, names, avatars | 17,066 values | none |
| Message links | name and text kept | ids, signer, keyed digest |
| Ledger growth | about 25,000 lines and 12 MB a day | about 7,700 lines and 4 MB a day (36 lines in about 7 minutes) |
| Stale ledger copy and voice-diag.jsonl | 37.7 MB and 0.9 MB | deleted |
| Received, wire bytes | 264.5 KB a minute | 243.9 KB a minute (Discord 20.9, was 4.1, with window traffic still draining) |
| snort / primal / nostr.net | 122.1 / 68.8 / 43.7 | 138.5 / 36.5 / 35.3 |
| sathoarder / kojira / purplerelay | 17.9 / 6.4 / 1.5 | 6.5 / 5.1 / 1.1 |
| Sent | 44.5 KB a minute | 45.9 KB a minute |
| CPU, memory | 4.6 percent of a core, 316 to 374 MB | about 3.3 percent, 427 to 443 MB (includes the traffic meter's remembered ids) |
| No-name warning | 84 percent of log bytes | once an hour for each author |

relay.snort.social is the one relay of the six that does not negotiate permessage-deflate (handshake read 2026-12-05), so its frames arrive at full size, and in the same sample it delivered about twice as many events as each other relay (693 against 162 to 336), almost all of them events it had already sent on this process. That second part is not yet explained and nothing was cut from snort.
