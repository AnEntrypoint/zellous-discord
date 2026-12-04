# Deletion parity: what Discord removes, Zellous removes

Status 2026-12-04: D1 to D4 approved as proposed and built. Found while building D1: the Zellous client's forum view (wireweave forum.js, also in the newest commit read) ignores deletions, so forum copies were only taken off the relays that honour them; since wireweave fd76fc3 (followed 2026-12-04) the forum view honours removals. D4 works on the newest 100 messages of each bridged channel and open thread; deletions older than that during a gap are not found.

## Why this first

A moderator who removes something on Discord (spam raid, abuse, a leaked address) believes it is gone. Where the bridged copy stays in Zellous, the bridge keeps publishing what staff decided to take down, and nobody on the Discord side can see that it did.

## Ranking of what remains for the bridge

| Rank | Item | Gain | Depends on |
|---|---|---|---|
| 1 | Deletion parity (this note) | safety; the bridge already holds every power needed | nothing outside the bridge |
| 2 | Bridge role: dry run (`bridge-role:plan`: both npubs, what changes signer, what would be refused) and shorter owner steps | admin control; unblocks the owner key leaving the host | owner runs the assignment |
| 3 | Discord ban or timeout honoured for linked Zellous accounts (BRIDGE_MENTION_MAP): the bridge stops carrying that person's Zellous messages into Discord while it lasts | safety: closes a way round a Discord ban | non-privileged GUILD_MODERATION intent; writing Zellous bans back needs the owner, the Bridge role has no ban right |
| 4 | Per-author and per-direction publish budgets, so one flooding side cannot starve the others | safety and UX under a raid | nothing |
| 5 | Report queue shown to Discord staff (`/reports`, ephemeral, read only, Manage Messages only) | admin UX | reports are public events; resolving stays in Zellous |
| 6 | Zellous audit log shown in Discord | admin UX | not recommended: entries are encrypted to staff, and the bridge reading them would mean using the owner key to decrypt |
| 7 | Topics and age marks on the mirrored list | UX | zellous naming the fields |

Threads, replies and edits already cross both ways (RUNBOOK section 16); the gaps left there are the deletion ones below and native replies, which Discord webhooks cannot send.

## Gaps found (read of the code, 2026-12-04)

| Removed on Discord | Before | Now |
|---|---|---|
| one message | removed, if bridged and paired | unchanged |
| bulk delete (purge tools, ban with message removal) | **never read: every copy stayed** | removed (built) |
| a message deleted while still being bridged | **delete dropped, copy published afterwards** | kept out (built) |
| an edit in flight when the message is deleted | new version published | kept out (built) |
| all reactions, or one emoji, cleared | **stayed** | Discord people's reactions removed (built) |
| a thread deleted (mirrored lines in the parent channel) | stays | D1 |
| a forum post or forum reply | **stays: the forum mirror never records or reads deletions** | D1 |
| a purge while the queue is backed up | the deletion waits behind the messages it removes; a queue over 1000 can drop it, 10 minutes expires it | D2 |
| a message older than the newest 5000 pairs | stays, silently | D3 |
| more than 20 deletions while the bridge was down | the rest stay, silently | D4 |

## Threat model

Trusted: the Discord gateway for the configured guild, and Discord's own permission check on who may delete. Zellous relays and clients are not trusted to forget.

The bridge gains no authority: it signs deletions only with the derived key of the Discord author whose copy it published (or the owner key for the existing case of a moderator removing a Discord copy of a Zellous message). It cannot remove anything a Zellous person posted by any new route.

Honest limits: a Nostr deletion is a request. Clients that follow it hide the copy; a relay or reader that kept it cannot be made to drop it. Nothing here makes removal on Zellous as final as on Discord.

## Abuse cases

| # | Case | Bound |
|---|---|---|
| A1 | a compromised Discord moderator purges history | same authority they already hold on Discord; only paired copies go; the count is logged per bulk event; there is no undo in Zellous |
| A2 | a bulk event from another guild, or a direct message | dropped before it becomes an event |
| A3 | a purge exhausts the publish budget and starves everything else | one deletion per author per 100 messages, not one per message |
| A4 | a spammer posts and deletes at once so the copy outlives the original | deleted ids are remembered (5000) and refused afterwards, including edits |
| A5 | a delete for an id the bridge never saw, to fill memory | the remembered set is bounded; no event is signed without a pair |
| A6 | clearing reactions to remove a Zellous person's reaction from Zellous | only reactions recorded as made by Discord people are removed |
| A7 (D1) | one click deletes a forum or thread and with it hundreds of copies | proposal: remove them, in batches, with a counter and an alert above 200 in an hour |
| A8 (D2) | deletions jumping the queue used to delay ordinary messages without end | proposal: deletions go ahead of queued messages but take at most half of each refill |
| A9 (D3) | a longer pair index is a longer record of who said what | proposal: ids and the derived signer only, no names or text, 90 days or 50,000 |

## Red checks

| Check | Fails when |
|---|---|
| unit: bulk deletion, split at 100 | any copy is left, a deletion is signed by a key other than its target's author, or the cap is exceeded (seen failing with the batch stopped early) |
| unit: delete before bridged; edit in flight | the remembered ids are removed (seen failing) |
| unit: one emoji, then all | another emoji or a Zellous reaction is removed |
| unit: gateway events | a handler is missing or another guild is accepted (seen failing) |
| live: `npm run removal:witness` (window B) | three labelled posts, two reactions, one emoji cleared, all cleared, one bulk delete: any copy left on the relays, or more than one deletion for the one author |
| D1 (to build) | a deleted forum post, forum reply or thread line is still shown by a Zellous client |
| D2 (to build) | with 500 messages queued, a deletion leaves later than 30 s after the Discord event, or a deleted unsent message is published at all |
| D3 (to build) | a message beyond the newest 5000 pairs cannot be removed |
| D4 (to build) | deletions left after a gap are not counted in /health and not retried |

## Decisions wanted

| # | Proposal | Cost of saying no |
|---|---|---|
| D1 | mirror thread and forum post deletion, including forum replies (needs the forum mirror to record the id pairs; copies made before then stay) | taken-down forum content stays public in Zellous |
| D2 | deletions overtake queued messages; a deleted message still queued is never sent | during a raid Zellous shows purged content for minutes, and an overloaded queue can lose the deletion |
| D3 | keep a deletion index of 90 days or 50,000 pairs, ids only | old messages cannot be taken down from Discord |
| D4 | after a gap, keep working through deletions 20 a minute instead of stopping at 20, and show what is left | a purge during downtime stays partly visible |

Not covered: a moderator removing a Discord copy of a Zellous message signs with the owner key; once that key leaves the host this needs the Bridge role's `bridge-delete`, to be done before it leaves.
