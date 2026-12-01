import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { checkStreamUrl, type Resolver, systemResolver } from "../radio/net.js";

export const DEFAULT_CLIP_BYTES = 1048576;
export const DEFAULT_CLIP_MS = 15000;
let clipBytes = DEFAULT_CLIP_BYTES;
let clipMs = DEFAULT_CLIP_MS;

export function setClipLimits(ms: number, bytes: number): void {
  clipMs = ms;
  clipBytes = bytes;
}

export function maxClipBytes(): number {
  return clipBytes;
}

export function maxClipMs(): number {
  return clipMs;
}
const PCM_BYTES_PER_MS = 192;

export async function fetchBlob(url: string, sha256: string, options: { allowPrivate: boolean; timeoutMs: number; resolver?: Resolver; fetcher?: typeof fetch }): Promise<Buffer> {
  const fetcher = options.fetcher ?? fetch;
  let current = url;
  for (let hop = 0; hop < 4; hop += 1) {
    const blocked = await checkStreamUrl(current, options.allowPrivate, options.resolver ?? systemResolver);
    if (blocked) throw new Error("CLIP_URL_" + blocked);
    const response = await fetcher(current, { redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new Error("CLIP_REDIRECT_EMPTY");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) throw new Error("CLIP_HTTP_" + response.status);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > clipBytes) throw new Error("CLIP_TOO_LARGE");
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = response.body?.getReader();
    if (!reader) throw new Error("CLIP_NO_BODY");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > clipBytes) { await reader.cancel(); throw new Error("CLIP_TOO_LARGE"); }
      chunks.push(Buffer.from(value));
    }
    const bytes = Buffer.concat(chunks);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) throw new Error("CLIP_SHA_MISMATCH");
    return bytes;
  }
  throw new Error("CLIP_TOO_MANY_REDIRECTS");
}

export function decodeClip(binary: string, bytes: Buffer, timeoutMs: number = 10000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0", "-vn", "-t", String(clipMs / 1000), "-f", "s16le", "-ac", "2", "-ar", "48000", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (error: Error | null, value?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { child.kill("SIGKILL"); reject(error); } else resolve(value!);
    };
    const timer = setTimeout(() => finish(new Error("CLIP_DECODE_TIMEOUT")), timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > clipMs * PCM_BYTES_PER_MS) { finish(new Error("CLIP_TOO_LONG")); return; }
      chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish(new Error("CLIP_DECODER_SPAWN: " + error.message)));
    child.on("close", (code) => {
      if (code !== 0 || total === 0) finish(new Error("CLIP_DECODE_FAILED"));
      else finish(null, Buffer.concat(chunks).subarray(0, total - (total % 3840)));
    });
    child.stdin.end(bytes);
  });
}
