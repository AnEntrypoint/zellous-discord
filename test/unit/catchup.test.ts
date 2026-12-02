import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CATCHUP_MAX_MS, CATCHUP_OVERLAP_MS, DowntimeCatchUp, snowflakeAt } from "../../src/live/catchup.js";

function rig(stored: Record<string, string[]>) {
  const clock = { at: 1_800_000_000_000 };
  const catchUp = new DowntimeCatchUp(join(mkdtempSync(join(tmpdir(), "zdb-catch-")), "alive.json"), () => clock.at);
  const asked: string[] = [];
  const delivered: string[] = [];
  const ports = (known: string[]) => ({
    channels: async () => Object.keys(stored),
    after: async (channelId: string, after: string) => { asked.push(after); if (channelId === "broken") throw new Error("no access"); return stored[channelId].map((id) => ({ id })); },
    known: (id: string) => known.includes(id),
    deliver: async (message: { id: string }) => { delivered.push(message.id); },
    failed: () => undefined
  });
  return { catchUp, clock, asked, delivered, ports };
}

test("messages posted while the bridge was down are delivered once, oldest first", async () => {
  const { catchUp, clock, asked, delivered, ports } = rig({ a: ["300", "100"], broken: [], b: ["200"] });
  catchUp.mark();
  const stopped = catchUp.lastAlive();
  clock.at += 20000;
  assert.equal(await catchUp.run(stopped, ports(["100"])), 2);
  assert.deepEqual(delivered, ["200", "300"]);
  assert.equal(asked[0], snowflakeAt(stopped! - CATCHUP_OVERLAP_MS));
  assert.equal(catchUp.recovered, 2);
});

test("a first start fetches nothing and a long outage reaches back only a quarter hour", async () => {
  const { catchUp, clock, asked, ports } = rig({ a: [] });
  assert.equal(catchUp.lastAlive(), null);
  assert.equal(await catchUp.run(null, ports([])), 0);
  assert.equal(asked.length, 0);
  catchUp.mark();
  const stopped = catchUp.lastAlive();
  clock.at += 3600000;
  await catchUp.run(stopped, ports([]));
  assert.equal(asked[0], snowflakeAt(clock.at - CATCHUP_MAX_MS));
});
