import type { ModerationView } from "./moderation-gate.js";

export function moderationLimits(bridgeIsHub: boolean, view: Pick<ModerationView, "aimedAtGuests"> | null): Record<string, unknown> {
  return {
    v: 1,
    signers: "the owner against anyone else, an admin against members and moderators, a moderator against members for everything but bans",
    zellousUsers: {
      serverMute: "not-forwarded-to-discord",
      serverDeafen: bridgeIsHub ? "no-audio-from-the-bridge" : "not-enforced-while-another-peer-is-hub",
      disconnect: "not-forwarded-until-they-rejoin",
      move: "not-forwarded-until-they-rejoin"
    },
    bridge: { serverMute: "discord-audio-not-sent-to-the-room", serverDeafen: "nothing-sent-to-discord", disconnect: "leaves-until-the-room-empties", move: "leaves-and-does-not-follow" },
    discordGuests: { serverMute: "unsupported", serverDeafen: "unsupported", disconnect: "unsupported", move: "unsupported", aimedAt: view?.aimedAtGuests ?? [] }
  };
}
