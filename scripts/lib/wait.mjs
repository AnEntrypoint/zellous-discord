import { cpus, loadavg } from "node:os";

const MARGIN = 4;
const FLOOR_MS = 30000;
const CEILING_MS = 600000;
export const BROWSER_BLOCK_CEILING_MS = 115000;
export const BROWSER_SLICE_MS = 75000;

export function loadFactor(load = loadavg()[0], cores = cpus().length) {
  return Math.max(1, load / Math.max(1, cores));
}

export function guardMs(expectedMs, factor = loadFactor()) {
  return Math.min(CEILING_MS, Math.round((expectedMs * MARGIN + FLOOR_MS) * factor));
}

export async function waitFor(label, expectedMs, check, options = {}) {
  const started = Date.now();
  const guard = options.guard ?? guardMs(expectedMs);
  const interval = options.intervalMs ?? 1000;
  let lastError = null;
  for (;;) {
    if (options.failed) {
      const reason = options.failed();
      if (reason) throw new Error(label + ": " + reason);
    }
    try {
      const found = await check();
      if (found) { console.log("WAIT " + label + " met after " + String(Date.now() - started) + "ms"); return found; }
      lastError = null;
    } catch (error) { lastError = error; }
    if (Date.now() - started >= guard) throw new Error(label + " not met in " + String(guard) + "ms (expected " + String(expectedMs) + "ms, load factor " + loadFactor().toFixed(1) + ")" + (lastError ? ": " + lastError.message : ""));
    await new Promise((done) => setTimeout(done, interval));
  }
}

function slice(label, expression, guard, soft, mark) {
  return "eval=(async function(){/*zdbGuard=" + String(guard) + "*//*" + mark + "*/var s=Date.now(),last='';for(;;){var v=false;try{v=await (async function(){return (" + expression + ")})()}catch(e){last=String(e&&e.message||e)}if(v)return JSON.stringify({zdbWait:" + JSON.stringify(label) + ",ok:true,ms:Date.now()-s});if(Date.now()-s>=" + String(guard) + "){var r={zdbWait:" + JSON.stringify(label) + ",ok:false,ms:Date.now()-s,error:last};if(" + String(soft) + ")return JSON.stringify(r);throw new Error('wait not met: '+JSON.stringify(r)+' page='+String(document.body&&document.body.innerText||'').slice(0,200))}await new Promise(function(x){setTimeout(x,250)})}})()";
}

let waitCount = 0;

export function stated(slot, line) {
  return line.startsWith("eval=") ? "eval=/*zdbState:" + slot + "*/" + line.slice(5) : line;
}

export function until(label, expression, expectedMs, options = {}) {
  const guard = options.guard ?? guardMs(expectedMs);
  const slices = Math.max(1, Math.ceil(guard / BROWSER_SLICE_MS));
  waitCount += 1;
  const id = waitCount;
  return Array.from({ length: slices }, (_, index) => {
    const last = index === slices - 1;
    return slice(label, expression, last ? guard - BROWSER_SLICE_MS * index : BROWSER_SLICE_MS, last ? options.soft === true : true, "zdbWaitId=" + String(id) + " zdbSlice=" + String(index) + (options.state ? " zdbState:" + options.state : ""));
  }).join("\n");
}

export function pageGuardMs(expectedMs) {
  return Math.min(BROWSER_SLICE_MS, guardMs(expectedMs));
}

export function browserBlocks(body) {
  const blocks = [[]];
  for (const line of body.split("\n")) {
    blocks.at(-1).push(line);
    if (line.includes("zdbGuard=")) blocks.push([]);
  }
  return blocks.filter((lines) => lines.length > 0).map((lines) => lines.join("\n"));
}

export function bodyBudgetMs(body, factor = loadFactor()) {
  const waits = [...body.matchAll(/zdbGuard=(\d+)/g)].reduce((sum, found) => sum + Number(found[1]), 0);
  return Math.min(BROWSER_BLOCK_CEILING_MS, waits + guardMs(10000, factor));
}

export const APP_READY = "!!(window.__zellous&&window.__zellous.servers&&window.__zellous.wireweave&&document.querySelector('a[title]'))";

export function anchorExists(title) {
  return "Array.from(document.querySelectorAll('a[title]')).some(function(a){return String(a.getAttribute('title')).split(': published by the bridge')[0]===" + JSON.stringify(title) + "})";
}
