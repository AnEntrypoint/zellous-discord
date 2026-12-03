# Dogfood ledger (stage C5, bridge half)

How a pass is run: npm run dogfood (23 timed steps on the live guild and relays, bounded labelled messages, removed afterwards, nothing audible), npm run catchup:witness (restarts the live service and posts, edits, deletes and reacts while it is down), npm run thread:witness, npm run comforts:witness, npm run chaos:probe (relay and gateway loss on an isolated instance), npm run sb-commands:witness and npm run welcome:witness. A bot cannot press a slash command, send a direct message to a bot, or speak, so those steps stay at handler or unit level and are listed below.

## Passes on 2026-12-02

| Pass | Bridge | Result |
|---|---|---|
| 1 | 1add7a7 | two real faults: typing from Discord showed the server owner, typing from Zellous never arrived (two further failures were faults in the script) |
| 2 | c39d917 | Zellous to Discord typing fixed; the other direction could not be driven with a second bot (the only usable voice token belongs to the bridge bot) |
| 3 | ffd463e | one failure: a typing step repeated within Discord's own ten second window; the script now waits it out |
| 4 | bd1e2da | 22 of 22 passed, none over its time budget |
| 5 | 58c68cb | 23 of 23 passed; restart pass: new message, edit, delete, reaction added and removed, Zellous reaction and delete all crossed |
| 6 | 0c5d9ae | 23 of 23 passed in four runs in a row, none over budget; restart pass green (down 7.5 s, missed message arrived after 10 s). One earlier run stopped after seven steps without its error being captured; the likeliest place, an unguarded wait for Discord's typing event, now retries three times and reports a failure |
| 7 | 51320e0 | 25 of 25 passed, none failed, none over budget, no test message left behind (ended 2026-12-02 20:31Z); the two new steps read the voice limits from /health and from the room |
| 8 | 4b4aa68 | window B green; 25 of 25 passed, none over budget; thread, comforts, name, mentions, fidelity, sb-commands, welcome and catchup witnesses green. A sender without a profile 0.6 s (was 3.8), a named sender behind a nameless one 1.8 s (was 2.7). Following the join link as a new visitor (desktop and phone) found 290 old test posts visible in Zellous and 17 in Discord, above minor |
| 9 | 1b1814e | after the cleanup, the relay backoff and the pin follow to 006e1ce: window B green, 25 of 25 passed, none over budget, fidelity green, 0 test posts left in Zellous or Discord by the whole run (2026-12-03 00:56Z) |
| 10 | 69646df | after moderation on the text path, the fifth relay and the pin follows to b456421 (2026-12-03 05:28Z): window B green; 25 of 25 passed, one over budget once (second message of a sender without a profile 3.4 s); two reruns 25 of 25 with none over (0.6 and 0.7 s for that step; "a named sender is not held up by a nameless one" 3.97 s in one). The ban check measured on live relays adds p50 144 ms, p95 195 ms, max 337 ms to a new author and nothing to a known one; host load average was 5 to 6; the cause of the slow step is not established. Fidelity green, 0 test posts left |

Times in pass 4: Discord to Zellous 0.3 to 1.2 s; Zellous to Discord 0.3 to 1.1 s; a sender with no profile 2.0 s (one retry before the fallback name); a message behind such a sender in the same channel 3.5 s; Zellous voice join brings the bot in 1.3 s; voice channel status line 5.7 s; leave 0.2 s.

Times in pass 6: Discord to Zellous 0.3 to 1.3 s; Zellous to Discord 0.2 to 1.0 s; a sender with no profile 1.1 s (was 2.0), the next from the same sender 0.6 s; a named message behind a nameless one 2.2 s (was 3.5); Zellous voice join 1.1 s; voice channel status line 1.3 s (was 5.7); leave 0.2 s.

## Friction found and fixed

| Friction | Fix | Witness |
|---|---|---|
| Discord messages posted while the bridge restarted were lost | fetched on the next ready, once, up to 15 minutes back | catchup:witness: posted during a 13.5 s restart, arrived exactly once |
| A Discord member typing showed the server owner as typing | signed by that member's bridged identity | dogfood, through the adapter code with this session's gateway event; not yet seen from a person (/metrics bridge_typing_to_zellous) |
| Typing from Zellous never showed in Discord | posted to the Discord typing endpoint | dogfood |
| Direct messages vanished silently | one hint a day to a Discord sender; bridged profiles say DMs are not delivered | profile note read back from the relays; the hint needs a person |
| Nothing told a Discord user where Zellous is | join link in the welcome pin, /sb help, empty soundboard, /radio status | link opened in a fresh browser offers to join; welcome pins edited in place, 10 of 10, none posted |
| /radio status read "unnamed station", "Switched off", "Last error: none" | says who can switch it on; no empty fields | unit, sb-commands:witness |
| A message no relay accepted was dropped at once | retried after 4 and 15 s before the mark | unit; chaos:probe passes (one relay healed in 2.6 s, two in 16 s) |
| One nameless sender delayed every channel | live queues per channel, lookups start on arrival | unit, dogfood |
| Reactions took up to 3.2 s | watch resubscribes after 0.75 s | dogfood: 0.9 and 1.1 s |
| The main relay connection had no free request slot on two relays | bridge subscriptions moved to the second connections | /health: 16 open of 40 and 12 of 40, nothing queued |
| Edits, deletes and reactions made during a restart were lost | compared and replayed after the missed messages; Zellous side re-reads 15 minutes | catchup:witness |
| The failure mark did not say what to do | a reply says what did not arrive and what to do, both sides, cleared on a successful Discord retry | comforts:witness, with a real failed delivery |
| A nameless sender was slow, and so was their next message | shorter lookups, quorum finish | dogfood: 1.1 and 0.6 s |
| The voice channel status line took about 6 s | faster tick and gap | dogfood: 1.3 s |
| Public thread conversations did not cross | mirrored with author name, 🧵 and link back; private and locked never | thread:witness: 0 events from private and locked threads |
| Zellous member threads (new in pin 08c4e38) did not reach Discord | shown in the parent channel marked 🧵; Discord replies return to the thread | thread:witness |
| Removing something Discord no longer had was logged as a failed delivery | treated as done | unit |
| Visitors saw no server owner profile | the signed event was copied unchanged to the other three relays; two serve it, relay.snort.social answers OK and does not | fresh browser shows the server name |

## What remains, ranked

Found 2026-12-03 after pass 10: the app now trusts a deletion of a Zellous message from an admin; the bridge removes the Discord copy only for a deletion by the author or the owner. Moderator-set nicknames are not applied to names shown in Discord.


Pass 6 found nothing above minor in any step it can drive. The old witness posts were removed with the owner's approval on 2026-12-02; npm run test-posts:cleanup lists any new ones.

Minor, for the Zellous web app: a new visitor following the join link gets the first-run dialog and the join dialog stacked on each other.

Held, waiting on the owner, and therefore not tested:

1. **Second voice token.** One of the two pool tokens is unusable, so only one voice channel is bridged at a time.
2. **Soundboard clip.** The board has no clips, so /sb play has never run against a real one.
3. **Person-run /sb and /radio.** Someone has to press /sb help, list, play, stop and /radio status; a bot cannot.

Minor:

4. Zellous web app: the join dialog keeps "Run by npub1nz9...cz42" because it writes that line once, before the owner profile arrives (docs/js/legacy/servers-join.js, showJoinPreview). The name resolves at about 1.5 s.
4a. Fixed in wireweave pin b456421, checked 2026-12-03 06:30Z to 06:41Z on the live site in headless Chromium with publishing blocked in the page: of 127 removed posts that relay.nostr.net still serves, the browser received 83 in the loaded history of #warez-and-wonders and #inference and showed none, including posts whose deletions are outside the newest 300 deletions of every relay. Control with the deletion lookups suppressed in the same page: 69 of them appeared. The load reached them without pressing Load older messages, so that button was not exercised. Earlier fault: the app asked for the newest deletions from anyone instead of deletions of the messages on screen.
5. relay.snort.social does not serve the owner profile.
6. Replay after a restart is bounded: 15 minutes of missed messages, the newest 100 messages per channel for edits, deletes and reactions, 20 deletes and 40 reaction changes.
7. Typing from Zellous shows as the bridge bot typing; Discord does not let a bot type under another name.
8. After a restart the replay of recent Zellous history takes tens of seconds; new messages are not held by it.
9. Never seen with a person: Discord typing reaching Zellous, the direct message hint, voice failure and recovery notices, custom status, the join chime (off).

## Not covered by this pass

Search, settings, first run inside the web app and the touch layout belong to the Zellous half of stage C5.
