import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpusScript from "opusscript";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex, resolveServerId } from "../dist/identity.js";
import { Logger } from "../dist/logger.js";
import { pcmRms } from "../dist/voice/energy.js";
import { ZellousVoiceBridge } from "../dist/voice/zellous.js";

const seconds = Number(process.argv[2] ?? 40);
const base = loadConfigFromEnvFile();
const healthBase = "http://127.0.0.1:" + String(base.healthPort);
const dir = mkdtempSync(join(process.env.LEVEL_PROBE_DIR ?? tmpdir(), "vlp-"));
mkdirSync(dir, { recursive: true });
process.env.RELAY_BUDGET_FILE = join(dir, "budget.log");
const config = { ...base, bridgeStateDir: dir, voiceStableHub: false, voiceKeepalive: false, voiceDiag: false, voiceBridgeOffererPrefix: "" };
const serverId = resolveServerId(config, ownerHex(base));
const health0 = await fetch(healthBase + "/health").then((r) => r.json());
const channel = process.env.LEVEL_PROBE_CHANNEL ?? health0.zellousVoiceBridge.channel;
const decoders = new Map();
const acc = new Map();
const bridge = new ZellousVoiceBridge(config, serverId, new Logger("error"), (peer, opus) => {
  let decoder = decoders.get(peer);
  if (!decoder) { decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO); decoders.set(peer, decoder); }
  let pcm;
  try { pcm = Buffer.from(decoder.decode(opus)); } catch { return; }
  const rms = pcmRms(pcm);
  const row = acc.get(peer) ?? { n: 0, sq: 0, peak: 0, audible: 0, bytes: 0 };
  row.n += 1; row.sq += rms * rms; row.bytes += opus.length;
  if (rms > row.peak) row.peak = rms;
  if (rms >= 200) row.audible += 1;
  acc.set(peer, row);
});
await bridge.join(channel);
const own = bridge.state().pubkey;
console.log("PROBE_JOINED " + channel + " as " + own.slice(0, 8));
const rows = [];
for (let tick = 0; tick < seconds; tick += 1) {
  await new Promise((r) => setTimeout(r, 1000));
  const h = await fetch(healthBase + "/health").then((r) => r.json()).catch(() => null);
  const mixer = h?.voiceAudio?.discordToZellous;
  const perPeer = {};
  for (const [peer, row] of acc) perPeer[peer.slice(0, 8)] = { pk: Math.round(row.peak), rms: row.audible ? Math.round(Math.sqrt(row.sq / row.n)) : 0, audible: row.audible, n: row.n, avgBytes: row.n ? Math.round(row.bytes / row.n) : 0 };
  acc.clear();
  const sources = Object.fromEntries(Object.entries(mixer?.perSource ?? {}).map(([id, s]) => [id, { rms: s.recentRms, ago: s.lastAudibleAgoMs }]));
  rows.push({ t: tick, received: perPeer, mixerOut: mixer ? { rms: mixer.output.recentRms, ago: mixer.output.lastAudibleAgoMs, peak: mixer.peakRmsOut } : null, sources, limiter: mixer?.limiter?.minGain });
  if (tick % 2 === 1) console.log("L " + JSON.stringify(rows[rows.length - 1]));
}
await bridge.close();
console.log("PROBE_DONE");
process.exit(0);
