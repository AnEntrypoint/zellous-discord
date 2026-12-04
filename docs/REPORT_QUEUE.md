# Report queue for Discord staff: /reports

Status: approved and built 2026-12-04. A moderator of one channel only (a channel grant of manage-messages) resolves reports only for messages the bridge has a copy of.

## Intent

Staff who live in Discord should see that something on the Zellous side has been reported, without giving the bridge any new power.

## What is read

Zellous reports are public Nostr events (kind 1984 tagged with the server) and resolutions are records signed by staff. The bridge reads both with the filters and queueOf() of the pinned wireweave; it never reimplements the queue. A resolution counts only from a key the policy engine allows manage-messages.

## What a Discord moderator may see

| Shown | Not shown |
|---|---|
| number of open items, and for each (at most 10): reason, how many reports, age, whether a bridge flag is among them | who reported |
| for a reported message the bridge has a Discord copy of, in a channel @everyone can view: a link to that copy | the text of any message |
| for anything else: that it is a message or a person in Zellous, with the first eight characters of the key | content or names from channels that are not carried |

## Rules

- Read only. Nothing is resolved, deleted or published; resolving stays in Zellous.
- Ephemeral replies only, in the bridged guild only.
- The command is registered with Manage Messages as the default permission, and the bridge checks the permission of the person who ran it again on every use, because a server owner can widen command permissions.
- One read per person every 10 s; a read that cannot reach the relay quorum says so instead of showing an empty queue.

## Abuse cases

| Case | Bound |
|---|---|
| a flood of fake reports | queueOf() counts at most 20 open reports per reporter; the reply shows 10 items |
| a report naming a hidden channel's message to learn about it | no link and no content for anything without a carried copy |
| report reason carrying a mention or markdown | reasons are reduced to letters, digits, space and hyphen; mentions are disabled on the reply |
| someone without Manage Messages | refused |

## Red checks

| Check | Fails when |
|---|---|
| unit | a person without Manage Messages gets the queue |
| unit | the reply names a reporter, quotes a message, or links a channel that is not carried |
| unit | a resolution by a key without manage-messages closes an item |
| unit | an unreachable relay set reads as "no reports" |
| unit | the reply is not ephemeral |
