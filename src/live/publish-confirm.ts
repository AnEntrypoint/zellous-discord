import type { Event } from "nostr-tools";
import type { WirePool } from "../wireweave-types.js";

export const CONFIRM_TIMEOUT_MS = 30000;

export function confirmedPublish(pool: WirePool, event: Event, timeoutMs: number = CONFIRM_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pool.removeEventListener("publish-status", listener);
      resolve(ok);
    };
    const listener = (status: { detail?: unknown }) => {
      const detail = status.detail as { id?: string; state?: string } | null | undefined;
      if (detail?.id !== event.id) return;
      if (detail.state === "sent") finish(true);
      if (detail.state === "failed") finish(false);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    pool.addEventListener("publish-status", listener);
    pool.publish(event);
  });
}

export async function publishWithRetry(attempt: () => Promise<boolean>, delays: number[], pause: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); })): Promise<boolean> {
  if (await attempt()) return true;
  for (const delay of delays) {
    await pause(delay);
    if (await attempt()) return true;
  }
  return false;
}
