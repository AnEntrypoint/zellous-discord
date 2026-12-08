# Honouring a Discord ban or timeout for a linked Zellous account

Status: B1 and B2 approved and built 2026-12-04; B3 (Ban Members on the bot) is an owner step. Owner steps and linking: docs/RUNBOOK.md section 20.

## Intent

Where a person has linked a Discord account to a Zellous key (docs/RUNBOOK.md section 20), a Discord ban or timeout of that person should not be walked round by posting from the Zellous side. While it lasts, the bridge stops carrying that key's messages, reactions, forum posts, typing and voice into Discord.

## What the bridge reads

| State | Source | Intent needed |
|---|---|---|
| timeout | the member's communication_disabled_until, read by REST for linked ids only, and member update packets when the privileged member intent is on | none for REST |
| ban | REST GET guild ban for linked ids; ban add and remove gateway events | GuildModeration (not privileged); the bot also needs the Ban Members permission to read bans |

Linked ids only, read every 60 s and on the gateway events. A read that fails keeps the last known state; a state never read refuses nothing and is a degraded feature.

## Limits

- Only linked accounts. A link is the person's own proof from both sides; an unlinked second key is untouched.
- One direction. It stops what crosses into Discord; the person stays free in Zellous.
- Without Ban Members the ban half cannot be read: health says so, timeouts still apply.
- A kick is not honoured: it ends when the person may rejoin, which Discord allows at once.

## Writing back to Zellous

Recommended: no. A Zellous ban or timeout is a moderation record of that server, the Bridge role holds no ban or timeout bit, and writing one would mean signing with the owner key on a host that is meant to lose it. The bridge reports the refusal in /health and the log (a count and the Discord id), so staff can decide in Zellous.

## Abuse cases

| Case | Bound |
|---|---|
| a Discord moderator times someone out to silence their Zellous side | only the crossing into Discord stops, which their Discord authority already covers |
| someone is talked into putting another person's code in their profile | the code names the Discord id it links, and either side revokes |
| the person unlinks while barred | refused until the ban or timeout ends |
| Discord API failure | last known state is kept; nothing new is refused |

## Red checks

| Check | Fails when |
|---|---|
| unit | a timed-out or banned linked key's message, reaction or voice is carried, or an unlinked key is refused |
| unit | an ended timeout still refuses |
| unit | a failed read lifts a known ban |
| live | the bot lacks Ban Members and health does not say so |

## Decisions wanted

| # | Proposal |
|---|---|
| B1 | honour timeouts and bans for linked accounts, Discord direction only |
| B2 | never write Zellous moderation records |
| B3 | give the bot Ban Members so bans can be read (owner step) |
