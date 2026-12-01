import { spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";

let radioResampler = "swr";

export function setRadioResampler(value: string): void {
  radioResampler = value === "soxr" ? "soxr" : "swr";
}

export function resampleArgs(): string[] {
  return radioResampler === "soxr" ? ["-af", "aresample=48000:resampler=soxr:precision=28:dither_method=triangular_hp"] : [];
}

export function pipeArgs(): string[] {
  return ["-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-probesize", "65536", "-analyzeduration", "1000000", "-fflags", "+nobuffer", "-i", "pipe:0", "-vn", ...resampleArgs(), "-f", "s16le", "-ac", "2", "-ar", "48000", "pipe:1"];
}

export const FRAME_BYTES = 960 * 2 * 2;
export const FRAME_MS = 20;

export function resolveDecoder(configured: string, pathEnv: string | undefined = process.env.PATH): string | null {
  const candidates = isAbsolute(configured) || configured.includes("/") ? [configured] : (pathEnv ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, configured));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { continue; }
  }
  return null;
}

export function decoderArgs(url: string, rwTimeoutMicros: number): string[] {
  return ["-nostdin", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "http,https,tcp,tls,crypto", "-rw_timeout", String(rwTimeoutMicros), "-probesize", "65536", "-analyzeduration", "1000000", "-fflags", "+nobuffer", "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", url, "-vn", ...resampleArgs(), "-f", "s16le", "-ac", "2", "-ar", "48000", "pipe:1"];
}

export interface StreamExit {
  code: number | null;
  signal: string | null;
  reason: string;
  bytes: number;
}

export interface StreamOptions {
  binary: string;
  url: string;
  startupTimeoutMs: number;
  stallTimeoutMs: number;
  highWaterBytes: number;
  lowWaterBytes: number;
  args?: string[];
  input?: () => Promise<{ response: Readable; abort: () => void }>;
}

export class RadioStream {
  private child: ChildProcessByStdio<Writable | null, Readable, Readable> | null = null;
  private abortInput: (() => void) | null = null;
  private queue: Buffer[] = [];
  private queued = 0;
  private bytes = 0;
  private paused = false;
  private lastData = Date.now();
  private watchdog: NodeJS.Timeout | null = null;
  private killReason = "";
  private stderrTail = "";
  private exited = false;
  private readonly done: Promise<StreamExit>;
  private finish!: (exit: StreamExit) => void;

  constructor(private readonly options: StreamOptions) {
    this.done = new Promise((resolve) => { this.finish = resolve; });
  }

  pid(): number | null {
    return this.child?.pid ?? null;
  }

  running(): boolean {
    return this.child !== null && !this.exited;
  }

  totalBytes(): number {
    return this.bytes;
  }

  lastStderr(): string {
    return this.stderrTail;
  }

  start(): Promise<StreamExit> {
    const child = spawn(this.options.binary, this.options.args ?? (this.options.input ? pipeArgs() : decoderArgs(this.options.url, 10000000)), { stdio: [this.options.input ? "pipe" : "ignore", "pipe", "pipe"] }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
    this.child = child;
    if (this.options.input && child.stdin) {
      const stdin = child.stdin;
      stdin.on("error", () => undefined);
      this.options.input().then(({ response, abort }) => {
        this.abortInput = abort;
        if (this.exited) { abort(); return; }
        response.on("error", () => { stdin.end(); });
        response.on("end", () => { stdin.end(); });
        response.pipe(stdin);
      }).catch((error: unknown) => {
        this.stderrTail = (error instanceof Error ? error.message : String(error)).slice(0, 200);
        this.kill("FETCH_FAILED");
      });
    }
    this.lastData = Date.now();
    child.stdout.on("data", (chunk: Buffer) => {
      this.lastData = Date.now();
      this.bytes += chunk.length;
      this.queue.push(chunk);
      this.queued += chunk.length;
      if (!this.paused && this.queued >= this.options.highWaterBytes) { this.paused = true; child.stdout.pause(); }
    });
    child.stderr.on("data", (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-300); });
    child.on("error", (error) => { this.killReason = "SPAWN_ERROR"; this.stderrTail = error.message.slice(0, 200); this.settle(null, null); });
    child.on("close", (code, signal) => this.settle(code, signal));
    this.watchdog = setInterval(() => {
      const waited = Date.now() - this.lastData;
      if (this.bytes === 0 && waited > this.options.startupTimeoutMs) this.kill("STARTUP_TIMEOUT");
      else if (this.bytes > 0 && !this.paused && waited > this.options.stallTimeoutMs) this.kill("STALL_TIMEOUT");
    }, 250);
    this.watchdog.unref();
    return this.done;
  }

  private settle(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.abortInput?.();
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.finish({ code, signal, reason: this.killReason || (code === 0 ? "ENDED" : "EXITED"), bytes: this.bytes });
  }

  nextFrame(): Buffer | null {
    if (this.queued < FRAME_BYTES) return null;
    const out = Buffer.alloc(FRAME_BYTES);
    let filled = 0;
    while (filled < FRAME_BYTES) {
      const head = this.queue[0];
      const take = Math.min(head.length, FRAME_BYTES - filled);
      head.copy(out, filled, 0, take);
      filled += take;
      if (take === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(take);
    }
    this.queued -= FRAME_BYTES;
    if (this.paused && this.queued <= this.options.lowWaterBytes && this.child) { this.paused = false; this.child.stdout.resume(); }
    return out;
  }

  queuedBytes(): number {
    return this.queued;
  }

  kill(reason: string): void {
    if (!this.child || this.exited) return;
    this.killReason = this.killReason || reason;
    this.child.kill("SIGTERM");
    const child = this.child;
    const hard = setTimeout(() => { if (!this.exited) child.kill("SIGKILL"); }, 400);
    hard.unref();
  }

  async stop(reason: string = "STOPPED"): Promise<StreamExit> {
    this.kill(reason);
    return this.done;
  }
}
