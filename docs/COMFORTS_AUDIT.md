# Comfort items audit, 2026-12-02

The 30 bridge items of the comfort spec, checked against what runs. "Live" means a witness on the real guild and relays; "unit" means tests only.

| # | Item | State | Evidence |
|---|---|---|---|
| 1 | Discord posts with only an attachment, sticker or embed | built | live fidelity:witness "attachment-only"; sticker and embed forms unit |
| 2 | Zellous images and files to Discord | built | live "zellous image in discord" |
| 3 | Zellous replies to Discord | built | live "zellous reply in discord" |
| 4 | Discord replies to Zellous | built | live "threaded reply" |
| 5 | Discord edits | built | live "edit" and "edit removes the original" |
| 6 | Readable mentions, channels, roles, emoji, timestamps; ping only mapped | built | live mentions:witness and fidelity "rendered parent" (channel, timestamp); custom emoji and command forms unit |
| 7 | Reactions with removal and custom emoji | built | live reaction and removal both ways; custom emoji unit |
| 8 | Long messages split | built | live "long message split" |
| 9 | Failed bridging tells the author | built | live comforts:witness puts the mark on a real message (failure simulated); the Zellous side unit |
| 10 | Delete of a Zellous-origin message | built | live "zellous delete in discord" |
| 11 | Pin and thread notices | built | live pin, new thread, archive; lock unit |
| 12 | Degraded prefix mode is visible | built | seen live 2026-12-02: /health webhooks.mode degraded-prefix with hint and a log warning |
| 13 | Names containing discord or clyde | was broken, fixed | the earlier substitution was refused by Discord and degraded the channel; live name:witness |
| 14 | Author without a profile; guest default avatar | built | live name:witness and window B profile witness (default avatar); guest avatar unit |
| 15 | /sb play defers its reply | built | unit; a bot cannot press a slash command |
| 16 | /sb stop | built | live registration and live handler |
| 17 | /sb help | built | live registration and live handler |
| 18 | Public "played" line | built | unit; needs a person and a clip |
| 19 | /sb list pages with names | built | live registration; paging unit (the live board has no clips) |
| 20 | Closest-name suggestions | built | unit |
| 21 | Readable autocomplete | built | live registration shows autocomplete; values unit |
| 22 | /radio status | built | live handler on the live radio |
| 23 | Registration failure notifies the operator once | was missing, built | live alert-issues:probe on GitHub (health simulated); dry run on the live service reads clear |
| 24 | Voice channel status line | built | live comforts:witness set and cleared it; not observed with a person in voice |
| 25 | Failure notice after 15 s | built | live comforts:witness (state simulated) |
| 26 | Recovery notice | built | live comforts:witness (state simulated) |
| 27 | Join and leave chime, off | built | unit; never played live |
| 28 | Bot status | built | live comforts:witness |
| 29 | Discord custom status in Zellous | built | unit; live not witnessed: 15 members have a custom status and none of them has written across the bridge |
| 30 | Pinned welcome per channel | built, on | live welcome:witness: 10 of 10 channels with exactly one, unchanged across later restarts |

## What is left, ranked

Superseded by the ranked ledger in docs/DOGFOOD.md (relay request slots, item 3 below, were fixed on 2026-12-02).

1. A person presses /sb help, list, play, stop and /radio status once; add one soundboard clip first (items 15 to 22).
2. The owner profile is on one of four relays only (relay.primal.net): saving the profile again in Zellous should spread it.
3. Relay subscription slots: relay.primal.net and nostr.sathoarder.com allow about 20 per connection and the main connection uses them all; a voice join adds more, which can displace the library's own profile watches or wait. Trim the library subscriptions the bridge does not use, or move more watches to the second connections.
4. One of the two installed voice tokens is unusable, so one Discord voice channel is bridged at a time.
5. Items 24 to 26 and 29 have not been seen with a real person.
6. After a restart the replayed backlog takes about two minutes, mostly lookups for authors who have no name anywhere.
7. The chime has never been heard (off by default).
