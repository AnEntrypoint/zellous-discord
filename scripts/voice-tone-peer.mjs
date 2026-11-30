import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpusScript from "opusscript";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { Logger } from "../dist/logger.js";
import { ZellousVoiceBridge } from "../dist/voice/zellous.js";

const hz = Number(process.argv[2] ?? 659);
const seconds = Number(process.argv[3] ?? 120);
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
