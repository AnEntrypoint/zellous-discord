import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dockerfile = readFileSync("Dockerfile", "utf8");
const ignore = readFileSync(".dockerignore", "utf8").split("\n");
const compose = readFileSync("deploy/compose.yaml", "utf8");

test("the image never receives secrets or state", () => {
  for (const entry of [".env", ".env.*", "data", ".git", ".gm"]) assert.ok(ignore.includes(entry), entry + " missing from .dockerignore");
  assert.ok(!/COPY\s+\.\s+\./.test(dockerfile), "whole-context COPY");
  assert.ok(!/COPY[^\n]*\.env/.test(dockerfile));
});

test("the image runs unprivileged, production-only and health-checked", () => {
  assert.match(dockerfile, /^USER node$/m);
  assert.match(dockerfile, /^HEALTHCHECK .*\/ready/m);
  assert.match(dockerfile, /npm prune --omit=dev/);
  assert.ok((dockerfile.match(/^FROM /gm) ?? []).length >= 2, "single stage");
});

test("the image install keeps an npm cache and gives up on a stalled fetch well inside the idle limit", () => {
  assert.match(dockerfile, /--mount=type=cache[^\n]*target=\/root\/\.npm[^\n]*npm ci --ignore-scripts --prefer-offline/);
  const timeout = Number(/npm_config_fetch_timeout=(\d+)/.exec(dockerfile)?.[1]);
  const maxWait = Number(/npm_config_fetch_retry_maxtimeout=(\d+)/.exec(dockerfile)?.[1]);
  assert.ok(timeout > 0 && timeout <= 60000 && maxWait <= 30000);
  const workflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(workflow, /build-contexts: npmseed=\.npmseed/);
  assert.match(workflow, /cache-to: type=gha,mode=max/);
});

test("compose publishes the health port on loopback only", () => {
  assert.match(compose, /"127\.0\.0\.1:8789:8789"/);
  assert.ok(!/- "8789:8789"/.test(compose));
});

test("hosted CI builds and watches the pin but runs no checks: those run on the bridge host through the gate", () => {
  const ciWorkflow = readFileSync(".github/workflows/ci.yml", "utf8");
  assert.match(ciWorkflow, /^ {2}image:$/m);
  assert.doesNotMatch(ciWorkflow, /npm (run|test|ci|audit)/);
  assert.match(readFileSync(".github/workflows/pin-drift.yml", "utf8"), /pin-drift\.mjs/);
  assert.doesNotMatch(readFileSync("scripts/pin-follow-pr.mjs", "utf8"), /gate\("(window:|unit|lint|live:)/);
});
