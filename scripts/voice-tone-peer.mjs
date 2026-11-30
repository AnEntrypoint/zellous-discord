import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpusScript from "opusscript";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { Logger } from "../dist/logger.js";
import { ZellousVoiceBridge } from "../dist/voice/zellous.js";

if (process.env.LIVE_TONE_OK !== "1") { console.error("TONE_PEER_REFUSED this would transmit audio into the live bridged room; only run it when the owner has said in the conversation that a tone may play now, then set LIVE_TONE_OK=1"); process.exit(2); }
const hz = Number(process.argv[2] ?? 659);
const maxSeconds = 5;
const seconds = Number(process.argv[3] ?? 3);
if (!(seconds > 0 && seconds <= maxSeconds)) { console.error("TONE_PEER_REFUSED burst must be 1 to " + String(maxSeconds) + " seconds, got " + String(process.argv[3])); process.exit(2); }
if (process.env.TONE_ANNOUNCED !== "1") { console.error("TONE_PEER_REFUSED the owner must be told first; announce the " + String(hz) + " Hz, " + String(seconds) + " s burst, then rerun with TONE_ANNOUNCED=1"); process.exit(2); }
const base = loadConfigFromEnvFile();
const dir = mkdtempSync(join(process.env.TONE_PEER_DIR ?? tmpdir(), "tone-peer-"));
process.env.RELAY_BUDGET_FILE = join(dir, "budget.log");
const config = { ...base, bridgeStateDir: dir, voiceStableHub: false, voiceKeepalive: false, voiceDiag: false, voiceBridgeOffererPrefix: "" };
const serverId = resolveServerId(config, ownerHex(base));
const health = await fetch("http://127.0.0.1:" + String(base.healthPort) + "/health").then((r) => r.json());
const bridge = new ZellousVoiceBridge(config, serverId, new Logger("error"), () => undefined);
await bridge.join(process.env.TONE_PEER_CHANNEL ?? health.zellousVoiceBridge.channel);
console.log("TONE_PEER_JOINED " + String(hz) + " Hz");
const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
let phase = 0;
const end = Date.now() + seconds * 1000;
let next = Date.now();
while (Date.now() < end) {
  const pcm = Buffer.alloc(960 * 4);
  for (let sample = 0; sample < 960; sample += 1) {
    const value = Math.round(9000 * Math.sin(phase));
    phase += (2 * Math.PI * hz) / 48000;
    pcm.writeInt16LE(value, sample * 4);
    pcm.writeInt16LE(value, sample * 4 + 2);
  }
  bridge.writeOpus(Buffer.from(encoder.encode(pcm, 960)));
  next += 20;
  await new Promise((r) => setTimeout(r, Math.max(0, next - Date.now())));
}
await bridge.close();
console.log("TONE_PEER_DONE");
process.exit(0);
