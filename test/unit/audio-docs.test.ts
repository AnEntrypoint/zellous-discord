import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AUDIO_SETTINGS, settingEnvName } from "../../src/voice/audio-settings.js";

test("the runbook lists every audio setting with its environment name and default", () => {
  const text = readFileSync("docs/RUNBOOK.md", "utf8");
  for (const def of AUDIO_SETTINGS) {
    const row = text.split("\n").find((line) => line.startsWith("| " + def.key + " |"));
    assert.ok(row, def.key + " missing from docs/RUNBOOK.md");
    assert.ok(row.includes(settingEnvName(def.key)), def.key + " env name");
    assert.ok(row.includes("| " + String(def.default) + " |"), def.key + " default");
    if (def.type === "int" || def.type === "float") assert.ok(def.zeroMeansFollow || row.includes(String(def.min) + " to " + String(def.max)), def.key + " range");
  }
});
