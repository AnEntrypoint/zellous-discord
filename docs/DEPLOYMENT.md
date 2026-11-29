# DEPLOYMENT.md

The repository includes a Dockerfile and deploy/compose.yaml. The container runs node dist/cli.js serve, mounts the ignored data directory for the durable ledger and generated identity, and exposes health port 8789.

Before deployment, create .env from .env.example, set the control token and comma-separated voice token pool, and enable the required intents. The image is built from src only (.dockerignore excludes .env, data, .git and .gm), runs as the node user with production dependencies and a HEALTHCHECK on /ready, and receives .env only at runtime through env_file. The mounted data directory must be writable by uid 1000. The Dockerfile could not be built in the audit session (no Docker daemon); test/unit/docker-hygiene.test.ts checks its shape.

Health endpoints are /health, /ready and /metrics, bound to HEALTH_HOST (127.0.0.1 by default). /ready is 503 until the engine started and while stopping; /health is 503 while stopping; POST /voice-proof needs HEALTH_AUTH_TOKEN as a bearer token when set and is loopback-only otherwise. /health reports status degraded plus degradedFeatures, privilegedIntentsEnabled, gatewayIntents, voiceTokenCount and voiceReflectionComplete; it never hides message-content, presence, member-list or voice-pool degradation. The service handles SIGTERM and SIGINT, stops the health server, unsubscribes both adapters, closes the relay pool and Discord client, and leaves the append-only ledger on disk. Restart replays the ledger, reconciles both inventories and re-establishes subscriptions.

CI runs install, typecheck, unit tests, integration tests, secret scan, secret red check and build. Live inventory and live voice smoke are operator commands because they need real credentials and guild state.

Stage 7 deployment needs BRIDGE_PRIVATE_KEY_HEX in .env for owner-signed Discover events. The private key must be mounted as a runtime secret, never baked into the image or logs.