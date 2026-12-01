import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Metrics } from "./observability.js";

export interface HealthOptions {
  host?: string;
  authToken?: string | null;
  ready?: () => { ready: boolean; reason?: string };
  metricsText?: () => string;
  audio?: { describe(): unknown; patch(body: Record<string, unknown>): { ok: boolean; errors: string[]; changed: string[] }; reset(keys?: string[]): { ok: boolean; errors: string[]; changed: string[] }; health(): Record<string, unknown> } | null;
}

function loopback(address: string | undefined): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function authorized(request: IncomingMessage, token: string | null): boolean {
  if (!token) return loopback(request.socket.remoteAddress);
  const header = String(request.headers.authorization ?? "");
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export class HealthServer {
  private readonly server: Server;

  constructor(private readonly port: number, private readonly metrics: Metrics, private readonly snapshot: () => Record<string, unknown>, private readonly onVoiceProof: (body: Record<string, unknown>) => { status: number; body: Record<string, unknown> } = () => ({ status: 404, body: { error: "not found" } }), private readonly options: HealthOptions = {}) {
    this.server = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/voice-proof" && request.method === "POST") {
        if (!authorized(request, this.options.authToken ?? null)) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ accepted: false, reason: "UNAUTHORIZED" }));
          request.resume();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        request.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 8192) chunks.push(chunk); });
        request.on("end", () => {
          let parsed: Record<string, unknown> = {};
          try { parsed = size <= 8192 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { parsed = {}; }
          const result = this.onVoiceProof(parsed);
          response.writeHead(result.status, { "content-type": "application/json" });
          response.end(JSON.stringify(result.body));
        });
        return;
      }
      if ((path === "/audio-settings" || path === "/audio-settings/reset") && this.options.audio) {
        const audio = this.options.audio;
        const send = (status: number, body: unknown): void => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
        if (!authorized(request, this.options.authToken ?? null)) { send(401, { error: "UNAUTHORIZED" }); request.resume(); return; }
        if (request.method === "GET" && path === "/audio-settings") { send(200, { ...audio.health(), settings: audio.describe() }); return; }
        if (request.method !== "POST") { send(405, { error: "METHOD_NOT_ALLOWED" }); request.resume(); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        request.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 8192) chunks.push(chunk); });
        request.on("end", () => {
          if (size > 8192) { send(413, { error: "TOO_LARGE" }); return; }
          let body: Record<string, unknown> = {};
          try { body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { send(400, { error: "BAD_JSON" }); return; }
          if (typeof body !== "object" || body === null || Array.isArray(body)) { send(400, { error: "BAD_BODY" }); return; }
          const result = path === "/audio-settings/reset" ? audio.reset(Array.isArray(body.keys) ? body.keys.map(String) : undefined) : audio.patch((typeof body.set === "object" && body.set !== null ? body.set : body) as Record<string, unknown>);
          send(result.ok ? 200 : 400, { ...result, settings: audio.health() });
        });
        return;
      }
      if (path === "/health") {
        const body = { status: "ok", ...this.snapshot() };
        response.writeHead(body.status === "stopping" ? 503 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
        return;
      }
      if (path === "/ready") {
        const state = this.options.ready ? this.options.ready() : { ready: true };
        response.writeHead(state.ready ? 200 : 503, { "content-type": "application/json" });
        response.end(JSON.stringify(state));
        return;
      }
      if (path === "/metrics" || path === "/metrics.json") {
        if (!authorized(request, this.options.authToken ?? null)) {
          response.writeHead(401, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "UNAUTHORIZED" }));
          return;
        }
        if (path === "/metrics" && this.options.metricsText) {
          response.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
          response.end(this.options.metricsText());
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(this.metrics.snapshot()));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not found" }));
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.options.host ?? "127.0.0.1", () => resolve());
    });
    this.metrics.set("health.starts", 1);
  }

  port_(): number {
    const address = this.server.address();
    return typeof address === "object" && address ? address.port : this.port;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.metrics.increment("health.stops");
  }
}