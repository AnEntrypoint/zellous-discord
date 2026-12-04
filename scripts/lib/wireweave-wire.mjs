export const WIRE = new Set([
  "src/auth.js",
  "src/bans.js",
  "src/bridge-channels.js",
  "src/capabilities/health.js",
  "src/channel-hex.js",
  "src/channel-threads.js",
  "src/channels-normalize.js",
  "src/channels.js",
  "src/chat.js",
  "src/data.js",
  "src/deletions.js",
  "src/dtag.js",
  "src/events.js",
  "src/forum.js",
  "src/frame.js",
  "src/fsm.js",
  "src/hub-election.js",
  "src/hub-liveness.js",
  "src/media.js",
  "src/membership.js",
  "src/mentions.js",
  "src/message.js",
  "src/outbox.js",
  "src/modules/voice-rooms.js",
  "src/modules/voice-thread.js",
  "src/pins.js",
  "src/policy/admission.js",
  "src/policy/bits.js",
  "src/policy/decide.js",
  "src/policy/index.js",
  "src/policy/lapse.js",
  "src/policy/listing.js",
  "src/policy/resolve.js",
  "src/policy/slowmode.js",
  "src/policy/verification.js",
  "src/policy/store.js",
  "src/presence.js",
  "src/reactions.js",
  "src/relay-pool.js",
  "src/roles.js",
  "src/servers.js",
  "src/soundboard-builtin.js",
  "src/soundboard-schema.js",
  "src/soundboard.js",
  "src/voice-activity.js",
  "src/voice-bridge-limits-schema.js",
  "src/voice-clips.js",
  "src/voice-guests-schema.js",
  "src/voice-quality.js",
  "src/voice-room-id.js",
  "src/voice-segment-frames.js",
  "src/voice-settings.js",
  "src/voice-stats.js",
  "src/voice-thread-audio.js",
  "src/voice-video.js",
  "src/voice.js",
  "src/wireweave.js"
]);

export const QUIET = new Set([
  "src/account.js",
  "src/audit.js",
  "src/clip-bus.js",
  "src/debug.js",
  "src/dm-file.js",
  "src/dm.js",
  "src/feedback.js",
  "src/invites.js",
  "src/lane-analyser.js",
  "src/lane-host.js",
  "src/lane-worker.js",
  "src/modules/hello-room.js",
  "src/modules/index.js",
  "src/modules/page-share.js",
  "src/modules/registry.js",
  "src/modules/servers-discovery.js",
  "src/modules/sharesies.js",
  "src/mutes.js",
    "src/pages.js",
  "src/polls.js",
  "src/remote-signer.js",
  "src/safe-storage.js",
  "src/selfroles.js",
  "src/server-search.js",
  "src/settings.js",
  "src/unread.js",
  "src/vad/clip-filter.js",
  "src/vad/constants.js",
  "src/vad/detector.js",
  "src/vad/frame-pipeline.js",
  "src/vad/index.js",
  "src/vad/lane-tap-worklet.js",
  "src/vad/pitch.js",
  "src/vad/rnnoise-loader.js",
  "src/vad/rnnoise-score.js",
  "src/vad/segmenter.js",
  "src/vad/stream-tap.js",
  "src/vad/tap-worklet.js"
]);

const ON_THE_WIRE = /publish|subscribe|finalizeEvent|\.sign\b|\bsign[A-Z]\w*\(|\bkinds?\b|\bimport\b|\bexport\b[^\n]*\bfrom\b|new URL\(|['"`]zellous|\bdtag\b|\bfetch\(|WebSocket|RTCPeerConnection/;

export function wireLines(text) {
  return text.split("\n").map((line) => line.trim()).filter((line) => ON_THE_WIRE.test(line));
}

export function wireChanged(before, after) {
  const counts = new Map();
  for (const line of wireLines(before)) counts.set(line, (counts.get(line) ?? 0) + 1);
  for (const line of wireLines(after)) counts.set(line, (counts.get(line) ?? 0) - 1);
  return [...counts.values()].some((count) => count !== 0);
}

export function manifestTouched(before, after) {
  const old = JSON.parse(before);
  const next = JSON.parse(after);
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const key of ["type", "main", "dependencies", "peerDependencies", "optionalDependencies"]) if (!same(old[key], next[key])) return "package.json changes " + key;
  for (const [key, value] of Object.entries(old.exports ?? {})) if (!same(value, next.exports?.[key])) return "package.json changes the export " + key;
  return "";
}

export const BARREL_ONLY = new Set([
  "src/capabilities/ask.js",
  "src/capabilities/decide.js",
  "src/capabilities/delegation.js",
  "src/capabilities/guest.js",
  "src/capabilities/index.js",
  "src/capabilities/lineage.js",
  "src/capabilities/pairing.js",
  "src/capabilities/records.js",
  "src/feedback-form.js",
  "src/feedback-tools.js",
  "src/profile.js",
  "src/reports.js",
  "src/terminal-filter.js",
  "src/terminal-guest.js"
]);

export const LISTS = { wire: WIRE, quiet: QUIET };

export function fileReason(name, wireDiffers, lists = LISTS) {
  if (lists.wire.has(name)) return "wire file " + name;
  if (!lists.quiet.has(name)) return "unclassified loaded file " + name;
  return wireDiffers() ? name + " changes a line that publishes, subscribes, signs, fetches or imports" : "";
}

export function unclassified(graph, lists = LISTS) {
  return [...graph].filter((name) => !lists.wire.has(name) && !lists.quiet.has(name)).sort();
}

export function classifyCompare(compare, manifests) {
  const reasons = [];
  if (!compare || !Array.isArray(compare.files)) return ["the compare of the two pins could not be read"];
  if (compare.status !== "ahead") reasons.push("the new pin is not ahead of the old one (" + String(compare.status) + ")");
  if (compare.files.length >= 300 || (compare.total_commits ?? 0) > (compare.commits?.length ?? 0)) reasons.push("the compare is too large to read whole");
  for (const file of compare.files) {
    const names = [file.filename, file.previous_filename].filter(Boolean);
    const patch = typeof file.patch === "string" ? file.patch.split("\n") : null;
    const changed = (sign) => (patch ?? []).filter((line) => line.startsWith(sign)).map((line) => line.slice(1)).join("\n");
    for (const name of names) {
      if (name === "package.json") {
        const why = manifests ? manifestTouched(manifests.before, manifests.after) : "package.json changes and could not be read";
        if (why) reasons.push(why);
      } else if (name === "src/index.js") {
        if (patch === null || changed("-").trim()) reasons.push("index.js changes or drops an existing line");
      } else if (WIRE.has(name) || QUIET.has(name)) {
        const why = fileReason(name, () => patch === null || wireChanged(changed("-"), changed("+")));
        if (why) reasons.push(why);
      }
    }
  }
  return [...new Set(reasons)];
}

const SCHEMA = /^src\/(dtag|channels-normalize|bridge-channels)\.js$|-schema\.js$/;
const EVENT_SHAPE = /\bkinds?\s*:|\btags\s*:|\[\s*['"][A-Za-z]['"]\s*,|\bdtag\(|content\s*:\s*JSON\.stringify|\b[A-Z_]*KINDS?\b\s*=/;

function shapeLines(text) {
  return text.split("\n").map((line) => line.trim()).filter((line) => EVENT_SHAPE.test(line)).sort().join("\n");
}

function exportedNames(text) {
  return new Set([...text.matchAll(/export\s*\{([^}]*)\}/g)].flatMap((match) => match[1].split(",").map((name) => name.trim().split(/\s+as\s+/).pop()).filter(Boolean)));
}

export function formatReason(name, before, after) {
  if (SCHEMA.test(name)) return "event format file " + name;
  if (name === "src/policy/index.js") {
    const kept = exportedNames(after);
    const gone = [...exportedNames(before)].filter((item) => !kept.has(item));
    return gone.length > 0 ? "the policy engine drops the export " + gone.join(", ") : "";
  }
  if (!WIRE.has(name) || name.startsWith("src/policy/")) return "";
  return shapeLines(before) !== shapeLines(after) ? name + " changes how an event is written or read" : "";
}

export function formatCompare(compare) {
  if (!compare || !Array.isArray(compare.files)) return ["the compare of the two pins could not be read"];
  if (compare.status !== "ahead") return ["the new pin is not ahead of the old one (" + String(compare.status) + ")"];
  if (compare.files.length >= 300 || (compare.total_commits ?? 0) > (compare.commits?.length ?? 0)) return ["the compare is too large to read whole"];
  const reasons = [];
  for (const file of compare.files) {
    for (const name of [file.filename, file.previous_filename].filter(Boolean)) {
      if (!WIRE.has(name) && !SCHEMA.test(name)) continue;
      if (typeof file.patch !== "string") { reasons.push("the change to " + name + " could not be read"); continue; }
      const lines = file.patch.split("\n");
      const side = (sign) => lines.filter((line) => line.startsWith(sign)).map((line) => line.slice(1)).join("\n");
      const why = formatReason(name, side("-"), side("+"));
      if (why) reasons.push(why);
    }
  }
  return [...new Set(reasons)];
}
