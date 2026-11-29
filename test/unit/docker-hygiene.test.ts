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

test("compose publishes the health port on loopback only", () => {
  assert.match(compose, /"127\.0\.0\.1:8789:8789"/);
  assert.ok(!/- "8789:8789"/.test(compose));
});
