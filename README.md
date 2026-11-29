# zellous-discord

A standalone bidirectional bridge between one Discord guild and one zellous server. It synchronizes room structure, messages, forum posts, per-server names and avatars, and reflects voice: one Discord bot identity joins a voice channel for the humans in it and carries the mix of everyone both ways with the matching Zellous voice room.

AGENTS.md is the single source for operating facts and constraints (secrets, intents, voice design, restart rule, pins). This file is orientation only; if the two disagree, AGENTS.md is right.

## Architecture

The service owns a Discord adapter, a wireweave-compatible Nostr adapter, a durable JSONL ledger, a reconciliation engine, a suppression ledger, a forum bridge and the voice reflection (a Discord voice pool plus a Zellous voice bridge peer). It imports the wireweave build that the live GitHub Pages client serves, in Node with injected dependencies, uses the live four-relay default with optional ZELLOUS_RELAYS override, and does not modify the static zellous browser app.

Discord guild 367741339393327104 maps to one zellous server. Categories, text channels, announcement channels, forums, threads, stages and voice channels map to zellous rooms or channels. Canonical envelopes carry source, source ID, operation, version and idempotency key. Replies, replay and echo suppression are ledgered. Messages, reactions, attachments, corrections, deletions, typing, presence and profiles cross through explicit mappers; Nostr kind 42 messages stay immutable, so Discord edits and deletions become explicit bridge corrections.

## Quick start

Copy .env.example to .env and fill DISCORD_TOKEN, DISCORD_VOICE_TOKENS, BRIDGE_PRIVATE_KEY_HEX, the guild ID and relay values; keep .env at mode 600. Then run npm ci --ignore-scripts, npm run check, npm run build and npm run serve. docs/SETUP.md has the full steps and docs/DEPLOYMENT.md the container.

## Verification

npm run window:a is the offline gate (CI runs the same list); npm run window:b is the live witness window. docs/VERIFICATION.md lists every witness and red check, docs/DONE_CHECK.md the dated read of the Done conditions.

## References

docs/PROTOCOL.md is the cross-system contract, docs/RESEARCH.md the pinned source and live API facts, docs/LIVE_PIN_DIFF.md the live pin history, docs/PROFILE_CONTRACT.md what the client renders for Discord authors, docs/RUNBOOK.md what to do when operating or debugging the live service (endpoints, metrics, restart, ledger compaction, key rotation, silent voice), docs/OPERATOR_RUNBOOK.md the credential and proof procedures.
