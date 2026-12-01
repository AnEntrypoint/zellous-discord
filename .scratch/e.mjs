import { SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import { loadConfigFromEnvFile } from "../dist/config.js";
import { ownerHex } from "../dist/identity.js";
const c = loadConfigFromEnvFile(); const o = ownerHex(c);
useWebSocketImplementation(globalThis.WebSocket);
const pool = new SimplePool();
const since = Math.floor(Date.now()/1000) - 6*3600;
for (const r of c.nostrRelays) {
  const ev = await pool.querySync([r], {kinds:[20043], authors:[o], since},{maxWait:6000}).catch(()=>[]);
  ev.sort((a,b)=>Number(a.tags.find(t=>t[0]==="ms")?.[1])-Number(b.tags.find(t=>t[0]==="ms")?.[1]));
  const ms = ev.map(e=>Number(e.tags.find(t=>t[0]==="ms")?.[1]));
  const gaps = ms.slice(1).map((m,i)=>m-ms[i]);
  console.log(r, "stored", ev.length, "min gap", Math.min(...gaps), "first", ms[0]&&new Date(ms[0]).toISOString(), "last", ms.at(-1)&&new Date(ms.at(-1)).toISOString());
  const bySec = {}; for (const e of ev) { const k = e.tags.find(t=>t[0]==="u")[1]+"@"+Math.floor(Number(e.tags.find(t=>t[0]==="ms")[1])/1000); bySec[k]=(bySec[k]||0)+1; }
  console.log(" max per user-second", Math.max(0,...Object.values(bySec)));
}
pool.destroy();
