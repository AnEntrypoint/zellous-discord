# SETUP.md

AGENTS.md is the source for constraints; this file is the order of operations.

1. Copy .env.example to .env and set DISCORD_TOKEN, DISCORD_VOICE_TOKENS and DISCORD_GUILD_ID. NOSTR_RELAYS defaults to the live GitHub Pages relay set; set ZELLOUS_RELAYS only to override it. Keep .env at mode 600; it is ignored by git and excluded from every witness.
2. Voice pool: create one Discord application and bot user per voice token and put every token in DISCORD_VOICE_TOKENS as a comma-separated list. One entry is enough: the bot that joins a channel carries a mix of every human in it, and more entries only allow more channels at once. Invite each bot to guild 367741339393327104 with View Channel, Connect, Speak and Request to Speak. Zero entries report VOICE_POOL_ABSENT and keep per-user-voice-reflection degraded.
3. DISCORD_PRIVILEGED_INTENTS=false runs the control-plane bridge with GUILDS, GUILD_MESSAGES, GUILD_MESSAGE_REACTIONS, GUILD_MESSAGE_TYPING and GUILD_VOICE_STATES; set it to true only after enabling MESSAGE_CONTENT, GUILD_PRESENCES and GUILD_MEMBERS in the Developer Portal. Text reflection works either way; with the switch off /health reports message-content, presence and member-list enrichment as degraded. Voice readiness does not depend on it.
4. Owner key: put the 64-hex private key matching the owner identity in AGENTS.md into the ignored .env as BRIDGE_PRIVATE_KEY_HEX, then run npm run discover:publish and npm run discover:query. Tests use a generated throwaway key. Key rotation status lives in AGENTS.md only.
5. Run npm ci --ignore-scripts and npm run window:a (the offline gate: typecheck, build, unit, integration, config, intent, alignment, red checks, secret scan and serve:check).
6. Duplicate-channel cleanup is owner-authorized and reversible: npm run cleanup, npm run cleanup:rollback, npm run cleanup:red-check (backup in data/cleanup-backup.json); relay snapshot reconciliation is npm run snapshot:reconcile, snapshot:rollback and snapshot:red-check. npm run serve is read-only by default (LIVE_INVENTORY_MODE=read-only, ZDBRIDGE_READ_ONLY=1).
7. Run npm run serve (or the container in docs/DEPLOYMENT.md). The health server binds HEALTH_HOST (127.0.0.1 by default); POST /voice-proof needs HEALTH_AUTH_TOKEN when set.

docs/OPERATOR_RUNBOOK.md has the operator procedures, token redaction rules and the real-human voice proof.
