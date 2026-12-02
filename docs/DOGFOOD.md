# Dogfood ledger (stage C5, bridge half)

How a pass is run: npm run dogfood (22 timed steps on the live guild and relays, bounded labelled messages, removed afterwards, nothing audible), npm run catchup:witness (restarts the live service and posts while it is down), npm run chaos:probe (relay and gateway loss on an isolated instance), npm run sb-commands:witness and npm run welcome:witness. A bot cannot press a slash command, send a direct message to a bot, or speak, so those steps stay at handler or unit level and are listed below.

## Passes on 2026-12-02

| Pass | Bridge | Result |
|---|---|---|
| 1 | 1add7a7 | two real faults: typing from Discord showed the server owner, typing from Zellous never arrived (two further failures were faults in the script) |
| 2 | c39d917 | Zellous to Discord typing fixed; the other direction could not be driven with a second bot (the only usable voice token belongs to the bridge bot) |
| 3 | ffd463e | one failure: a typing step repeated within Discord's own ten second window; the script now waits it out |
| 4 | bd1e2da | 22 of 22 passed, none over its time budget |

Times in pass 4: Discord to Zellous 0.3 to 1.2 s; Zellous to Discord 0.3 to 1.1 s; a sender with no profile 2.0 s (one retry before the fallback name); a message behind such a sender in the same channel 3.5 s; Zellous voice join brings the bot in 1.3 s; voice channel status line 5.7 s; leave 0.2 s.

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

## What remains, ranked

Above minor, and not something the bridge can settle alone:

1. **Owner profile on one relay of four.** Every first-time visitor sees the server as "Run by npub1nz9...cz42". Needs the owner to save their Zellous profile again (or to allow the bridge to copy the already signed event to the other relays).
2. **Thread conversations do not cross.** A Zellous user sees only a "new thread" notice. Mirroring them publishes thread text to public relays, so it is an owner decision; private threads must stay out in any case.
3. **One voice channel at a time**, and a person must be the first to try /sb help, list, play, stop and /radio status: one of the two voice tokens is unusable (owner), and bots cannot press slash commands. The board has no clips.

Minor:

4. Edits, deletes and reactions made during a restart are not replayed (new messages are).
5. Typing from Zellous shows as the bridge bot typing; Discord does not let a bot type under another name.
6. The ⚠️ mark on a failed message does not say what to do.
7. A sender with no name anywhere is about 2 to 4 s slower, and so is the next message in that channel.
8. The voice channel status line can take about 6 s.
9. After a restart the replay of recent Zellous history takes 80 to 120 s; new messages are not held by it.
10. Never seen with a person: voice failure and recovery notices, custom status, the join chime (off).

## Not covered by this pass

Search, settings, first run inside the web app and the touch layout belong to the Zellous half of stage C5.
