import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { manifest, windowEntries } from "../../scripts/manifest.mjs";

const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };

test("every npm witness in the manifest exists in package.json and ids are unique per window", () => {
  const seen = new Set<string>();
  for (const entry of manifest) {
    if (entry.command === "npm" && entry.commandArgs[0] === "run") assert.ok(pkg.scripts[entry.name], "npm script missing for " + entry.id);
    assert.ok(!seen.has(entry.id), "duplicate manifest id " + entry.id);
    seen.add(entry.id);
  }
});

test("window a contains the whole offline window and window b is live only", () => {
  const offline = windowEntries("offline").map((entry) => entry.id);
  const a = windowEntries("a").map((entry) => entry.id);
  for (const id of offline) assert.ok(a.includes(id), id + " missing from window a");
  assert.ok(windowEntries("b").every((entry) => entry.live === true), "a window b entry is not marked live");
  assert.ok(!windowEntries("offline").some((entry) => entry.live === true), "a live entry is in the offline window");
});

test("the offline window contains no step that publishes, restarts or posts to live systems", () => {
  const forbidden = ["discover:publish", "snapshot:reconcile", "live:restart", "text:marker", "ui:marker", "forum:witness", "attribution:witness", "profile:witness", "tag:witness", "source:truth", "serve:check"];
  for (const entry of windowEntries("offline")) assert.ok(!forbidden.includes(entry.name) || entry.args.includes("--self-test"), entry.id + " is live but in the offline window");
});

test("every witness or red-check script in scripts is reachable from package.json", () => {
  const used = Object.values(pkg.scripts).join(" ");
  const helpers = new Set(["manifest.mjs", "playwriter.mjs", "discord-rest.mjs", "profile-probe.mjs", "pin-drift.mjs", "start-live.mjs", "secret-fixtures.mjs"]);
  for (const file of readdirSync("scripts").filter((name) => name.endsWith(".mjs") && !helpers.has(name))) assert.ok(used.includes("scripts/" + file), file + " is not referenced by any npm script");
});
