import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { extractPin, fetchText, PAGES_INDEX, runStartPin } from "./lib/live-pin.mjs";
import { describeMove, judgeMove } from "./pin-drift.mjs";

const nl = String.fromCharCode(10);
const livePin = "3de75cbc350616aa433ce2ddb9d3498f89cdd549";
const previousLivePin = "ccdde0c2987db9f38a4e0fab17dfc5636b8cc185";
const devPin = "4508d66ff4cd3fde31959cc8b998810f367be321";
const liveRelays = ["wss://relay.primal.net", "wss://relay.snort.social", "wss://relay.nostr.net", "wss://nostr.sathoarder.com", "wss://purplerelay.com", "wss://relay.nostrcheck.me"];
const SETTLE_MS = 90000;
const pagesBridge = "https://anentrypoint.github.io/zellous/js/wireweave-bridge.js";
const changedFiles = ["src/hub-liveness.js","src/lane-analyser.js","src/lane-host.js","src/lane-worker.js","src/modules/voice-thread.js","src/servers.js","src/unread.js","src/vad/clip-filter.js","src/vad/detector.js","src/vad/index.js","src/vad/rnnoise-loader.js","src/vad/stream-tap.js","src/voice-thread-audio.js","src/voice.js"];
const allowedDevPinFiles = new Set(["AGENTS.md", "docs/PROTOCOL.md", "docs/RESEARCH.md", "docs/LIVE_PIN_DIFF.md", "docs/SPEC_ALIGNMENT.md", "src/config.ts", "scripts/live-alignment.mjs", "scripts/spec-alignment.mjs", "test/unit/live-alignment.test.ts"]);
const allowedPreviousPinFiles = new Set(["AGENTS.md", "README.md", "docs/PROTOCOL.md", "docs/RESEARCH.md", "docs/LIVE_PIN_DIFF.md", "docs/RELEASE_NOTES.md", "docs/SPEC_ALIGNMENT.md", "docs/PENDING_VALIDATION.md", "scripts/live-alignment.mjs", "scripts/spec-alignment.mjs", "docs/CLIENT_PATCH.md", "docs/DONE_CHECK.md"]);
const requiredVoiceFields = ["relay", "streamId", "src", "muteMs", "unmuteMs", "fragment", "clipSpliced", "relayed", "remoteKeys", "hb", "relays", "hub", "uplinkClass", "presenceLiveMs", "hubLiveness", "linkAlive", "hbAt", "netAt", "jitter", "suspect", "seen", "routeTimer", "routeFor", "myClass", "calmAt", "claim", "cls", "relayMap", "relayTxs"];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function extractRelays(bridgeText) {
  const own = "state.nostrRelays || [";
  const deferred = "state.nostrRelays ? { relays: state.nostrRelays }";
  if (bridgeText.indexOf(own) >= 0) return relayList(bridgeText, own);
  assert(bridgeText.indexOf(deferred) >= 0, "live Pages relay default mismatch: the page no longer says where its relays come from");
  return relayList(readFileSync("node_modules/wireweave/src/relay-pool.js", "utf8"), "const DEFAULT_RELAYS = [");
}

function relayList(text, key) {
  const start = text.indexOf(key) + key.length;
  const end = text.indexOf("]", start);
  const quote = String.fromCharCode(34);
  const apostrophe = String.fromCharCode(39);
  return text.slice(start, end).split(",").map(function(part) { return part.trim().split(quote).join("").split(apostrophe).join(""); }).filter(Boolean);
}

function trackedFiles() {
  const tracked = execFileSync("git", ["ls-files"]).toString().trim().split(nl);
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"]).toString().trim().split(nl);
  return [...new Set([...tracked, ...untracked])].filter(Boolean);
}

function readTracked() {
  const result = new Map();
  for (const file of trackedFiles()) {
    if (file === "package-lock.json") continue;
    result.set(file, readFileSync(file, "utf8"));
  }
  return result;
}

function assertNoStaleLivePin(files) {
  const lock = readFileSync("package-lock.json", "utf8");
  assert(lock.indexOf(previousLivePin) < 0, "stale previous live pin in package-lock.json");
  for (const [file, text] of files) {
    if (allowedPreviousPinFiles.has(file) || file.startsWith("docs/archive/")) continue;
    assert(text.indexOf(previousLivePin) < 0, "stale previous live pin in " + file);
  }
}

function assertLiveArtifacts(indexText, bridgeText) {
  assert(extractPin(indexText) === livePin, "live Pages pin mismatch");
  assertLiveRelays(bridgeText);
}

function assertLiveRelays(bridgeText) {
  assert(JSON.stringify(extractRelays(bridgeText)) === JSON.stringify(liveRelays), "live Pages relay default mismatch");
}

async function checkLive({ read, startPin, settle, lag }) {
  const attempt = async function() {
    const page = await read();
    try { assertLiveArtifacts(page.index, page.bridge); } catch (error) { return { page, error }; }
    return { page, error: null };
  };
  if (!(await attempt()).error) return { verdict: "aligned", pin: livePin };
  await settle();
  const second = await attempt();
  if (!second.error) return { verdict: "aligned-after-retry", pin: livePin };
  const pin = extractPin(second.page.index);
  if (!pin || pin === livePin) throw second.error;
  assertLiveRelays(second.page.bridge);
  if (startPin === livePin) return { verdict: "moved-during-run", pin };
  const move = await lag(pin);
  if (!move || move.alert) throw second.error;
  return { verdict: "lagging", pin, move };
}

function assertNoStaleDevPin(files) {
  for (const [file, text] of files) {
    if (allowedDevPinFiles.has(file) || file.startsWith("docs/archive/")) continue;
    assert(text.indexOf(devPin) < 0, "stale development pin in " + file);
  }
}

function assertLivePin(files) {
  assert(files.get("package.json").indexOf(livePin) >= 0, "package.json missing live pin");
  assert(files.get("src/config.ts").indexOf("LIVE_WIREWEAVE_PIN") >= 0, "config missing live pin constant");
  assert(files.get("src/config.ts").indexOf(livePin) >= 0, "config missing live pin value");
  assert(files.get("docs/PROTOCOL.md").indexOf(livePin) >= 0, "protocol contract missing live pin");
  assert(files.get("docs/RESEARCH.md").indexOf(livePin) >= 0, "research missing live pin");
  assert(files.get("docs/LIVE_PIN_DIFF.md").indexOf(livePin) >= 0, "diff document missing live pin");
}

function extractBridgeRelays(configText) {
  const match = /export const BRIDGE_RELAYS = \[([^\]]*)\]/.exec(configText);
  assert(match, "config names no BRIDGE_RELAYS");
  return [...match[1].matchAll(/"(wss:\/\/[^"]+)"/g)].map(function(item) { return item[1]; });
}

function assertRelayDefault(files) {
  const env = files.get(".env.example");
  const config = files.get("src/config.ts");
  const bridgeRelays = extractBridgeRelays(config);
  assert(bridgeRelays.length >= 4, "bridge relay set has fewer than four relays");
  assert(bridgeRelays.filter(function(relay) { return liveRelays.includes(relay); }).length >= 2, "the live client shares fewer than two relays with the bridge, so it cannot see bridge events");
  assert(env.indexOf("NOSTR_RELAYS=" + bridgeRelays.join(",")) >= 0, "env example missing the bridge relay set");
  const clientOnly = liveRelays.filter(function(relay) { return !bridgeRelays.includes(relay); });
  const bridgeOnly = bridgeRelays.filter(function(relay) { return !liveRelays.includes(relay); });
  if (clientOnly.length + bridgeOnly.length > 0) console.log("RELAY_ALIGNMENT_NOTE client defaults not in the bridge set: " + clientOnly.join(",") + "; bridge relays not in the client defaults: " + bridgeOnly.join(","));
  assert(env.indexOf("ZELLOUS_RELAYS=") >= 0, "env example missing ZELLOUS_RELAYS");
  assert(config.indexOf("ZELLOUS_RELAYS") >= 0, "config missing ZELLOUS_RELAYS");
  for (const relay of liveRelays) assert(config.indexOf(relay) >= 0, "config missing live relay " + relay);
  assert(config.indexOf("wss://offchain.pub") < 0, "config retains development relay wss://offchain.pub");
  assert(config.indexOf("wss://nostr-pub.wellorder.net") < 0, "config retains development relay wss://nostr-pub.wellorder.net");
}

function assertProtocolReconciled(changed, files) {
  assert(JSON.stringify(changed) === JSON.stringify(changedFiles), "unresolved protocol difference: changed file set differs");
  const diff = files.get("docs/LIVE_PIN_DIFF.md");
  for (const file of changed) assert(diff.indexOf(file + " reconciled") >= 0, "unresolved protocol difference: " + file);
  const contract = files.get("src/contract.ts");
  const protocol = files.get("docs/PROTOCOL.md");
  const types = files.get("src/types.ts");
  assert(types.indexOf(" | " + String.fromCharCode(34) + "relay" + String.fromCharCode(34)) >= 0, "VoiceSignal missing relay signal type");
  for (const field of requiredVoiceFields) {
    assert(contract.indexOf(field) >= 0, "contract missing voice field " + field);
    assert(protocol.indexOf(field) >= 0, "protocol missing voice field " + field);
  }
}

function protocolChangedFiles(files) {
  const diff = files.get("docs/LIVE_PIN_DIFF.md");
  for (const file of changedFiles) assert(diff.indexOf(file + " reconciled") >= 0, "unresolved protocol difference: " + file);
  return changedFiles;
}

function expectThrow(operation, label) {
  let threw = false;
  try { operation(); } catch { threw = true; }
  assert(threw, label + " did not fail");
}

async function selfTestRun(bridge) {
  const page = function(pin, relays = bridge) { return { index: "wireweave@" + pin, bridge: relays }; };
  const run = async function(pages, startPin, allowed = false) {
    let reads = 0;
    let waits = 0;
    const result = await checkLive({ read: async function() { reads += 1; return pages[Math.min(reads, pages.length) - 1]; }, startPin, settle: async function() { waits += 1; }, lag: async function() { return { alert: !allowed }; } });
    return { ...result, waits };
  };
  const refused = async function(pages, startPin, label) {
    let threw = false;
    try { await run(pages, startPin); } catch { threw = true; }
    assert(threw, label + " did not fail");
  };
  const next = "f".repeat(40);
  const wrongRelays = "state.nostrRelays || [" + String.fromCharCode(34) + "wss://elsewhere" + String.fromCharCode(34) + "]";
  assert((await run([page(livePin)], livePin)).waits === 0, "an aligned page waited");
  assert((await run([page(next), page(livePin)], null)).verdict === "aligned-after-retry", "a page that settled did not pass");
  assert((await run([page(next)], livePin)).verdict === "moved-during-run", "a push during the run failed the run");
  assert((await run([page(next)], next, true)).verdict === "lagging", "a lag the follow rule allows failed the run");
  await refused([page(next)], null, "a pin mismatch with no pin read at the start");
  await refused([page(next)], next, "a pin mismatch present when the run started");
  await refused([page(next, wrongRelays)], livePin, "a relay mismatch behind a push during the run");
  await refused([page(livePin, wrongRelays)], livePin, "a relay mismatch on the pinned page");
  const record = join(mkdtempSync(join(tmpdir(), "zdb-pin-")), "window-pin.json");
  const at = async function(part, tree, pin, now) { return (await runStartPin(record, part, tree, async function() { return pin; }, now)).pin; };
  assert(await at("a", "t1", livePin, 0) === livePin, "window A did not read the pin");
  assert(await at("b", "t1", next, 1000) === livePin, "window B did not take the pin window A started with");
  assert(await at("b", "t2", next, 2000) === next, "window B took the pin of another tree");
  assert(await at("b", "t2", livePin, 4 * 60 * 60 * 1000) === livePin, "window B took a stale pin");
  rmSync(dirname(record), { recursive: true });
}

async function selfTest() {
  const stale = new Map([["package.json", "github:AnEntrypoint/wireweave#" + devPin]]);
  expectThrow(function() { assertNoStaleDevPin(stale); }, "stale development pin");
  const staleLive = new Map([["src/config.ts", previousLivePin]]);
  expectThrow(function() { assertNoStaleLivePin(staleLive); }, "stale previous live pin");
  const missingRelay = new Map([
    [".env.example", "NOSTR_RELAYS=wss://relay.damus.io" + nl + "ZELLOUS_RELAYS="],
    ["src/config.ts", "ZELLOUS_RELAYS" + nl + "wss://relay.damus.io"]
  ]);
  expectThrow(function() { assertRelayDefault(missingRelay); }, "missing live relay default");
  const unresolved = new Map([
    ["docs/LIVE_PIN_DIFF.md", "src/chat.js reconciled"],
    ["src/contract.ts", requiredVoiceFields.join(",")],
    ["docs/PROTOCOL.md", requiredVoiceFields.join(",")],
    ["src/types.ts", " | " + String.fromCharCode(34) + "relay" + String.fromCharCode(34)]
  ]);
  expectThrow(function() { assertProtocolReconciled(["src/unexpected.js"], unresolved); }, "unresolved protocol difference");
  const quotedRelays = liveRelays.map(function(relay) { return String.fromCharCode(34) + relay + String.fromCharCode(34); }).join(",");
  const bridge = "state.nostrRelays || [" + quotedRelays + "]";
  expectThrow(function() { assertLiveArtifacts("wireweave@" + previousLivePin, bridge); }, "stale live Pages pin");
  expectThrow(function() { extractRelays("state.relaysSomewhereElse"); }, "a page that does not say where its relays come from");
  assert(JSON.stringify(extractRelays("...(state.nostrRelays ? { relays: state.nostrRelays } : {})")) === JSON.stringify(liveRelays), "library relay default mismatch");
  await selfTestRun(bridge);
  console.log("LIVE_ALIGNMENT_SELF_TEST_PASS");
}

async function main() {
  if (process.argv.includes("--self-test")) {
    await selfTest();
    return;
  }
  const files = readTracked();
  const offline = process.argv.includes("--offline");
  if (!offline) {
    const result = await checkLive({
      read: async function() { return { index: await fetchText(PAGES_INDEX), bridge: await fetchText(pagesBridge) }; },
      startPin: process.env.ZDB_LIVE_PIN_AT_START || null,
      settle: function() { return new Promise(function(resolve) { setTimeout(resolve, SETTLE_MS); }); },
      lag: function(pin) { return judgeMove(pin, livePin); }
    });
    if (result.verdict === "lagging") console.log("LIVE_ALIGNMENT_LAGGING the bridge pins " + livePin + " and the live page serves " + result.pin + ", within the follow rule: " + describeMove(result.move));
    if (result.verdict === "moved-during-run") console.log("LIVE_ALIGNMENT_MOVED the live page moved to " + result.pin + " while this run was going; it matched " + livePin + " at the start. Follow with npm run pin:follow -- " + result.pin);
  }
  assertNoStaleDevPin(files);
  assertNoStaleLivePin(files);
  assertLivePin(files);
  assertRelayDefault(files);
  const changed = protocolChangedFiles(files);
  assertProtocolReconciled(changed, files);
  console.log((offline ? "LIVE_ALIGNMENT_OFFLINE_PASS" : "LIVE_ALIGNMENT_PASS") + " pin=" + livePin + " relays=" + String(liveRelays.length) + " protocolChangedFiles=" + String(changed.length));
}

await main();