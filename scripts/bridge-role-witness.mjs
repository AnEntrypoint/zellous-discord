import assert from "node:assert/strict";

function judge(steps) {
  assert.ok(steps.ownerless.signer === "none" && steps.ownerless.guests === 0 && !steps.ownerless.limits && steps.ownerless.features.includes("bridge-state-unsigned"), "an unassigned bridge without the owner key showed or hid something wrongly");
  assert.ok(steps.assigned.signer === "role" && steps.assigned.shownBy === steps.keys.state && steps.assigned.guests === 1 && steps.assigned.limits && steps.assigned.speaking, "the client did not take roster, limits and speaking from the assigned role key");
  assert.ok(steps.removed.signer === "none" && steps.removed.guests === 0 && !steps.removed.limits && /removed/.test(steps.removed.reason), "removing the role did not silence the bridge visibly");
  assert.ok(steps.fallback.signer === "owner" && steps.fallback.shownBy === steps.keys.owner && steps.fallback.guests === 1 && steps.fallback.limits, "the owner key did not publish while the role was unassigned");
  assert.ok(steps.switched.signer === "role" && steps.switched.shownBy === steps.keys.state && steps.switched.speaking, "the bridge did not move from the owner key to the role key");
  assert.ok(steps.returned.signer === "owner" && steps.returned.shownBy === steps.keys.owner && steps.returned.guests === 1 && steps.returned.limits, "the bridge did not fall back to the owner key after removal");
  assert.ok(steps.foreign.signer === "owner" && steps.foreign.standing === "refused" && /only the owner/.test(steps.foreign.reason) && steps.foreign.features.includes("bridge-role-refused"), "a role given by an admin was not shown as refused");
  assert.ok(steps.banned.signer === "owner" && steps.banned.standing === "refused" && /banned/.test(steps.banned.reason), "a banned role holder was not shown as refused");
}

if (process.argv.includes("--self-test")) {
  const keys = { state: "s", owner: "o" };
  const good = { keys, ownerless: { signer: "none", guests: 0, limits: false, features: ["bridge-state-unsigned"] }, assigned: { signer: "role", shownBy: "s", guests: 1, limits: true, speaking: true }, removed: { signer: "none", guests: 0, limits: false, reason: "the owner removed it" }, fallback: { signer: "owner", shownBy: "o", guests: 1, limits: true }, switched: { signer: "role", shownBy: "s", speaking: true }, returned: { signer: "owner", shownBy: "o", guests: 1, limits: true }, foreign: { signer: "owner", standing: "refused", reason: "only the owner can", features: ["bridge-role-refused"] }, banned: { signer: "owner", standing: "refused", reason: "banned" } };
  judge(good);
  for (const bad of [{ ownerless: { ...good.ownerless, guests: 1 } }, { assigned: { ...good.assigned, shownBy: "o" } }, { removed: { ...good.removed, guests: 1 } }, { returned: { ...good.returned, signer: "none" } }, { foreign: { ...good.foreign, standing: "not-assigned" } }]) assert.throws(() => judge({ ...good, ...bad }));
  console.log("BRIDGE_ROLE_WITNESS_SELF_TEST_PASS");
  process.exit(0);
}

process.env.ZDBRIDGE_PROBE = "1";
process.env.RELAY_PUBLISH_GATE = "off";
const { mkdtempSync } = await import("node:fs");
const { resolve, join } = await import("node:path");
const { finalizeEvent, generateSecretKey, getPublicKey } = await import("nostr-tools/pure");
const { loadConfigFromEnvFile, SecretString } = await import("../dist/config.js");
const { bridgeStateKey } = await import("../dist/identity.js");
const { NostrAdapter } = await import("../dist/adapters/nostr.js");
const { MappingStore } = await import("../dist/mapping.js");
const { Ledger } = await import("../dist/ledger.js");
const { BridgeEchoStore } = await import("../dist/sync/echo.js");
const { RelayGuestPublisher } = await import("../dist/guests/publisher.js");
const { RoomLimitsPublisher } = await import("../dist/voice/room-limits.js");
const { zellousVoiceRoomId } = await import("../dist/voice/presence.js");
const { voiceBridgePubkey } = await import("../dist/voice/zellous.js");
const { startRig } = await import("./lib/av-rig.mjs");

const PAGE = `import * as NostrTools from "nostr-tools";
import * as XState from "xstate";
import { createWireweave } from "wireweave";
window.rig = {
  start(relay, key) {
    const ww = createWireweave({ nostrTools: NostrTools, xstate: XState, relays: [relay], storage: localStorage });
    ww.auth.importKey(key);
    ww.pool.autoRotate = false;
    ww.pool.connect();
    this.ww = ww;
    return ww.auth.pubkey;
  },
  async watch(serverId, room) {
    this.ww.roles.subscribe(serverId);
    this.rooms = this.ww.modules.protocolFor("voice-rooms").createVoiceRooms({ relayPool: this.ww.pool, auth: this.ww.auth, roles: this.ww.roles });
    await this.rooms.watch(serverId, [room]);
  },
  view(serverId, room) {
    const guests = this.rooms.guests(serverId, room);
    return { guests: guests.length, speaking: guests.some((g) => g.speaking), limits: !!this.rooms.bridgeLimits(serverId, room), signers: this.rooms.bridgeKeys(serverId, room) };
  },
  async setBridge(serverId, pubkey, on) { await this.ww.roles.setBridge(serverId, pubkey, on); },
  async makeAdmin(serverId, pubkey) { await this.ww.roles.setRole(serverId, pubkey, "admin"); }
};
window.rigReady = true;
`;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const rig = await startRig(resolve("."), PAGE);
const owner = generateSecretKey();
const admin = generateSecretKey();
const ownerPub = getPublicKey(owner);
const serverId = ownerPub + ":bridge-role";
const channel = "General";
const roomId = zellousVoiceRoomId(serverId, channel);
const hex = (key) => Buffer.from(key).toString("hex");
const quiet = { info: () => undefined, warn: () => undefined, error: (message) => console.log("BRIDGE_ERROR " + message), child: () => quiet };
const base = loadConfigFromEnvFile();
const state = mkdtempSync(join(rig.work, "state-"));
const steps = {};
const running = [];

function startBridge(withOwnerKey) {
  const config = { ...base, nostrRelays: [rig.relayUrl], bridgeStateDir: state, zellousServerOwnerHex: ownerPub, zellousServerId: serverId, bridgePrivateKeyHex: withOwnerKey ? new SecretString(hex(owner)) : null };
  const adapter = new NostrAdapter(config, serverId, quiet, new MappingStore(new Ledger(join(state, "ledger-" + String(running.length) + ".jsonl"))), new BridgeEchoStore(state));
  const role = adapter.bridgeRole({ stateKey: bridgeStateKey(config), ownerKey: withOwnerKey ? owner : null, voicePubkey: voiceBridgePubkey(config), voiceRooms: () => [], log: () => undefined });
  const guests = new RelayGuestPublisher(adapter.pool, role.signingKey(), serverId, quiet);
  const limits = new RoomLimitsPublisher(adapter.pool, role.signingKey(), serverId, () => undefined);
  role.onSigner((key) => { guests.resign(key); limits.resign(key); });
  role.start();
  guests.roster(roomId, [{ id: "111111111111111111", name: "Dana", avatar: "", selfMute: false, selfDeaf: false, since: Date.now() }]);
  const timer = setInterval(() => limits.offer(roomId, { v: 1, moderation: { zellousUsers: { serverMute: "not-forwarded-to-discord", serverDeafen: "no-audio-from-the-bridge", disconnect: "not-forwarded-until-they-rejoin", move: "not-forwarded-until-they-rejoin" } }, hub: { bridgeIsHub: false }, discord: { camera: false, screenPicture: false }, opus: { minKbps: 6, maxKbps: 510 } }), 1000);
  const stop = async () => { clearInterval(timer); guests.stop(); role.close(); await adapter.close(); };
  const bridge = { adapter, role, guests, stop, stateKey: bridgeStateKey(config) };
  running.push(bridge);
  return bridge;
}

try {
  const A = await rig.openPage();
  const B = await rig.openPage();
  const json = JSON.stringify;
  await A.evaluate("window.rig.start(" + json(rig.relayUrl) + "," + json(hex(owner)) + ")");
  await B.evaluate("window.rig.start(" + json(rig.relayUrl) + "," + json(hex(generateSecretKey())) + ")");
  for (const page of [A, B]) await page.evaluate("window.rig.watch(" + json(serverId) + "," + json(channel) + ")");
  const view = () => B.evaluate("window.rig.view(" + json(serverId) + "," + json(channel) + ")");
  const setBridge = (pubkey, on) => A.evaluate("window.rig.setBridge(" + json(serverId) + "," + json(pubkey) + "," + String(on) + ")");
  const until = async (name, bridge, wanted) => {
    let seen;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const report = bridge.role.report();
      const client = await view();
      seen = { signer: report.signingWith, standing: report.statePublishing.standing, reason: report.statePublishing.reason, features: bridge.role.features(), guests: client.guests, limits: client.limits, speaking: client.speaking, shownBy: client.signers[0] ?? null };
      if (wanted(seen)) break;
      await sleep(200);
    }
    steps[name] = seen;
    console.log("BRIDGE_ROLE_STEP " + name + " " + json(seen));
    return seen;
  };
  const speak = async (bridge) => { await sleep(1200); bridge.guests.edge(roomId, "111111111111111111", true); };

  let bridge = startBridge(false);
  const statePub = getPublicKey(bridge.stateKey);
  steps.keys = { state: statePub, owner: ownerPub };
  await sleep(3000);
  await until("ownerless", bridge, (seen) => seen.signer === "none" && seen.guests === 0);
  await setBridge(statePub, true);
  await until("assignedRoster", bridge, (seen) => seen.signer === "role" && seen.guests === 1 && seen.limits);
  await speak(bridge);
  await until("assigned", bridge, (seen) => seen.speaking);
  await setBridge(statePub, false);
  await until("removed", bridge, (seen) => seen.signer === "none" && seen.guests === 0 && !seen.limits);
  await bridge.stop();

  await sleep(1100);
  bridge = startBridge(true);
  await until("fallback", bridge, (seen) => seen.signer === "owner" && seen.shownBy === ownerPub && seen.guests === 1 && seen.limits);
  await sleep(1100);
  await setBridge(statePub, true);
  await until("switchedRoster", bridge, (seen) => seen.signer === "role" && seen.shownBy === statePub);
  await speak(bridge);
  await until("switched", bridge, (seen) => seen.speaking);
  await sleep(1100);
  await setBridge(statePub, false);
  await until("returned", bridge, (seen) => seen.signer === "owner" && seen.shownBy === ownerPub && seen.guests === 1 && seen.limits);
  await A.evaluate("window.rig.makeAdmin(" + json(serverId) + "," + json(getPublicKey(admin)) + ")");
  await sleep(1100);
  bridge.adapter.pool.publish(finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-member:" + serverId + ":" + statePub], ["s", serverId]], content: json({ roles: ["bridge"] }) }, admin));
  await until("foreign", bridge, (seen) => seen.standing === "refused");
  await sleep(1100);
  bridge.adapter.pool.publish(finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [["d", "zellous-ban:" + serverId + ":" + statePub], ["s", serverId]], content: json({ action: "ban" }) }, owner));
  await until("banned", bridge, (seen) => /banned/.test(seen.reason));
  judge(steps);
  console.log("BRIDGE_ROLE_WITNESS_PASS server=throwaway relay=isolated");
} catch (error) {
  console.log("BRIDGE_ROLE_WITNESS_FAIL " + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
} finally {
  for (const bridge of running) await bridge.stop().catch(() => undefined);
  await rig.close();
}
setTimeout(() => process.exit(process.exitCode ?? 0), 500);
