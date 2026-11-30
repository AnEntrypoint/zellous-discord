import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { servicePids } from "../../scripts/lib/env.mjs";

const sleeper = (env: Record<string, string>) => spawn(process.execPath, ["-e", "setTimeout(function(){},15000)", "dist/cli.js", "serve"], { env: { ...process.env, ...env }, stdio: "ignore" });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("probe instances (ZDBRIDGE_PROBE=1) are not counted as the live service, so the watchdog and live-restart never touch them", async () => {
  const live = sleeper({ ZDBRIDGE_PROBE: "0" });
  const probe = sleeper({ ZDBRIDGE_PROBE: "1" });
  try {
    await wait(400);
    const pids = servicePids();
    assert.ok(pids.includes(live.pid as number), "the live-like process must be listed");
    assert.ok(!pids.includes(probe.pid as number), "the probe process must not be listed");
  } finally {
    live.kill("SIGKILL");
    probe.kill("SIGKILL");
  }
});
