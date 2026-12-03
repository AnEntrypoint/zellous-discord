import { publishGate } from "./publish-gate.js";
import { parseDailyCaps, publishMeter, type QuotaPool } from "./publish-meter.js";
import { relayBlocks, type BlockablePool } from "./relay-blocks.js";
import { SharedBudget } from "./shared-budget.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as NostrTools from "nostr-tools";
import * as XState from "xstate";
import WebSocket from "ws";
import { createEmptyRegister, installPolyfill } from "werift/polyfill";
import { createWireweave } from "wireweave/wireweave";
import type { Config } from "./config.js";
import { bridgeSecretKey } from "./identity.js";
import type { Wireweave } from "./wireweave-types.js";

class NodeMediaStreamTrack {
  enabled = true;
  kind = "audio";
  stop(): void {}
}

class NodeMediaStream {
  getAudioTracks(): NodeMediaStreamTrack[] {
    return [new NodeMediaStreamTrack()];
  }
  getTracks(): NodeMediaStreamTrack[] {
    return this.getAudioTracks();
  }
}

class NodeAudioElement {
  autoplay = false;
  playsInline = false;
  muted = false;
  volume = 1;
  style = { display: "none" };
  dataset: Record<string, string> = {};
  srcObject: unknown = null;
  play(): Promise<void> {
    return Promise.resolve();
  }
  pause(): void {}
  remove(): void {}
}

class NodeRTCSessionDescription {
  constructor(init: Record<string, unknown>) {
    Object.assign(this, init);
  }
}

class NodeRTCIceCandidate {
  constructor(init: Record<string, unknown>) {
    Object.assign(this, init);
  }
}

class NodeAudioContext {
  state = "suspended";
  sampleRate = 48000;
  destination = { connect: () => {}, disconnect: () => {} };
  resume(): Promise<void> {
    return Promise.resolve();
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  createDynamicsCompressor(): { threshold: { value: number }; knee: { value: number }; ratio: { value: number }; attack: { value: number }; release: { value: number }; connect: () => void; disconnect: () => void } {
    return { threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 1 }, attack: { value: 0 }, release: { value: 0 }, connect: () => {}, disconnect: () => {} };
  }
  createBufferSource(): { buffer: unknown; onended: (() => void) | null; connect: () => void; disconnect: () => void; start: () => void; stop: () => void } {
    return { buffer: null, onended: null, connect: () => {}, disconnect: () => {}, start: () => {}, stop: () => {} };
  }
  createMediaStreamDestination(): { stream: NodeMediaStream; connect: () => void } {
    return { stream: new NodeMediaStream(), connect: () => {} };
  }
  createGain(): { gain: { value: number }; connect: () => void; disconnect: () => void } {
    return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
  }
  createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
    return { connect: () => {}, disconnect: () => {} };
  }
  createAnalyser(): { fftSize: number; frequencyBinCount: number; smoothingTimeConstant: number; getByteFrequencyData: (buffer?: Uint8Array) => void; getByteTimeDomainData: (buffer?: Uint8Array) => void; getFloatTimeDomainData: (buffer?: Float32Array) => void; connect: () => void; disconnect: () => void } {
    return { fftSize: 2048, frequencyBinCount: 1024, smoothingTimeConstant: 0, getByteFrequencyData: () => {}, getByteTimeDomainData: (buffer?: Uint8Array) => { buffer?.fill(128); }, getFloatTimeDomainData: (buffer?: Float32Array) => { buffer?.fill(0); }, connect: () => {}, disconnect: () => {} };
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

class NodeAudioWorkletNode {
  port = { postMessage: () => {} };
  connect(): void {}
}

export function fileStorage(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const path = join(stateDir, "wireweave-storage.json");
  const load = function(): Record<string, string> {
    try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, string> : {}; } catch { return {}; }
  };
  const persist = function(values: Record<string, string>): void { writeFileSync(path, JSON.stringify(values), { mode: 0o600 }); };
  const mergeServerIcons = function(values: Record<string, string>, value: string): string {
    try {
      const previous = JSON.parse(values.zn_servers ?? "[]") as Array<Record<string, unknown>>;
      const next = JSON.parse(value) as Array<Record<string, unknown>>;
      for (const server of next) {
        const found = previous.find(function(item) { return item.id === server.id; });
        if (found && typeof found.icon === "string" && found.icon) server.icon = found.icon;
      }
      return JSON.stringify(next);
    } catch { return value; }
  };
  return {
    getItem: (key: string) => load()[key] ?? null,
    setItem: (key: string, value: string) => {
      const values = load();
      values[key] = key === "zn_servers" ? mergeServerIcons(values, value) : value;
      persist(values);
    },
    removeItem: (key: string) => {
      const values = load();
      delete values[key];
      persist(values);
    }
  };
}

export function installNodeMediaGlobals(): void {
  const uninstall = installPolyfill({ mediaRegister: [createEmptyRegister()] });
  const target = globalThis as unknown as Record<string, unknown>;
  if (!target.navigator) target.navigator = { mediaDevices: { getUserMedia: async () => new NodeMediaStream() } };
  target.HTMLAudioElement = NodeAudioElement;
  target.AudioContext = NodeAudioContext;
  target.AudioWorkletNode = NodeAudioWorkletNode;
  void uninstall;
}

export interface NodeWireweaveOptions {
  secretKey?: Uint8Array;
  stateSubdir?: string;
  relays?: string[];
}

export function createNodeWireweave(config: Config, options: NodeWireweaveOptions = {}): Wireweave {
  installNodeMediaGlobals();
  publishMeter.configure(process.env.ZDBRIDGE_PROBE === "1" ? null : join(config.bridgeStateDir, "publish-meter.json"), parseDailyCaps(config.relayDailyCaps));
  const global = globalThis as unknown as { WebSocket?: typeof globalThis.WebSocket };
  if (global.WebSocket) global.WebSocket = publishMeter.socket(global.WebSocket);
  const ww = createWireweave({
    nostrTools: NostrTools,
    xstate: XState,
    storage: fileStorage(options.stateSubdir ? join(config.bridgeStateDir, options.stateSubdir) : config.bridgeStateDir),
    relays: options.relays ?? config.nostrRelays,
    WebSocketImpl: publishMeter.socket(WebSocket),
    mediaDevices: (globalThis as unknown as { navigator: { mediaDevices: unknown } }).navigator.mediaDevices
  }) as Wireweave;
  const secretKey = options.secretKey ?? bridgeSecretKey(config);
  ww.auth.importKey(Buffer.from(secretKey).toString("hex"));
  ww.pool.autoRotate = false;
  (ww.pool as unknown as { outbox: unknown }).outbox = null;
  relayBlocks.attach(ww.pool as unknown as BlockablePool);
  publishMeter.attach(ww.pool as unknown as QuotaPool);
  publishGate.configure({ burst: config.relayPublishBurst, perMinute: config.relayPublishPerMinute });
  publishGate.useShared(new SharedBudget(undefined, config.relayIpBudgetPerMinute));
  if (process.env.ZDBRIDGE_PROBE !== "1" || process.env.RELAY_PUBLISH_GATE !== "off") publishGate.attach(ww.pool);
  ww.pool.connect();
  ww.servers.init();
  return ww;
}