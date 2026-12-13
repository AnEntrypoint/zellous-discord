import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BARREL, bridgeImports, bridgeSources, importGraph, snapshot } from "./lib/wireweave-graph.mjs";
import { BARREL_ONLY, QUIET, unclassified, WIRE } from "./lib/wireweave-wire.mjs";

const inside = (url) => url.split("/node_modules/wireweave/")[1];

export function missed(records, graph, specifiers) {
  const problems = [];
  for (const record of records) {
    const child = inside(record.url);
    if (record.parent.includes("/node_modules/wireweave/")) {
      const parent = inside(record.parent);
      if (parent !== BARREL && graph.has(parent) && !graph.has(child)) problems.push(parent + " loaded " + child + ", which the graph lacks");
    } else if (record.parent.includes("/dist/") && !specifiers.has(record.specifier) && !(record.specifier.startsWith("file:") && graph.has(inside(record.url)))) problems.push("the built bridge imports " + record.specifier + ", which src does not show");
  }
  return [...new Set(problems)];
}

export function unlisted(records, graph) {
  const loaded = records.map((item) => inside(item.url)).filter((name) => name && /\.m?js$/.test(name) && name !== BARREL);
  return [...new Set(loaded)].filter((name) => !WIRE.has(name) && !QUIET.has(name) && !(BARREL_ONLY.has(name) && !graph.has(name))).sort();
}

function record() {
  const directory = mkdtempSync(join(tmpdir(), "zdb-graph-"));
  const output = join(directory, "loads.json");
  try {
    execFileSync(process.execPath, ["--import", pathToFileURL(join(process.cwd(), "scripts/lib/wireweave-record.mjs")).href, "scripts/lib/wireweave-load.mjs"], { env: { ...process.env, ZDB_GRAPH_RECORD: output }, stdio: ["ignore", "inherit", "inherit"], timeout: 60000 });
    return JSON.parse(readFileSync(output, "utf8"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function fixture(change = {}) {
  const files = new Map(Object.entries({
    "package.json": JSON.stringify({ type: "module", dependencies: { a: "1" }, exports: { ".": "./src/index.js", "./direct": "./src/direct.js" } }),
    "src/index.js": "export * as used from './used.js';\nexport { Other } from './other.js';",
    "src/used.js": "import './deep.js';\nexport const u = 1;",
    "src/deep.js": "export const w = new URL('./worklet.js', import.meta.url);",
    "src/worklet.js": "export const k = 1;",
    "src/direct.js": "export const lazy = () => import('./lazy.js');",
    "src/lazy.js": "export const l = 1;",
    "src/other.js": "export const Other = 1;",
    ...change
  }));
  const uses = bridgeImports(new Map([["src/a.ts", "import { used } from \"wireweave\";\nimport { lazy } from \"wireweave/direct\";\nimport type { Gone } from \"wireweave\";"]]));
  return { files, ...importGraph(files, uses) };
}

function selfTest() {
  const base = fixture();
  assert.deepEqual([...base.graph].sort(), ["src/deep.js", "src/direct.js", "src/lazy.js", "src/used.js", "src/worklet.js"]);
  const url = (name) => "file:///r/node_modules/wireweave/" + name;
  assert.equal(missed([{ specifier: "./deep.js", parent: url("src/used.js"), url: url("src/deep.js") }], base.graph, new Set()).length, 0);
  assert.equal(missed([{ specifier: "./other.js", parent: url("src/used.js"), url: url("src/other.js") }], base.graph, new Set()).length, 1);
  assert.equal(missed([{ specifier: "wireweave/hidden", parent: "file:///r/dist/a.js", url: url("src/hidden.js") }], base.graph, new Set(["wireweave"])).length, 1);
  const loadedAs = (name) => unlisted([{ url: "file:///r/node_modules/wireweave/" + name }], new Set(["src/terminal-filter.js"]));
  assert.deepEqual([loadedAs("src/voice.js"), loadedAs("src/dm.js"), loadedAs("src/profile.js"), loadedAs("src/terminal-filter.js"), loadedAs("src/brand-new.js")], [[], [], [], ["src/terminal-filter.js"], ["src/brand-new.js"]]);
  assert.deepEqual(unclassified(new Set(["src/voice.js", "src/dm.js", "src/brand-new.js"])), ["src/brand-new.js"]);
  assert.throws(() => bridgeImports(new Map([["src/a.ts", "const p = \"node_modules/wireweave/src/x.js\";"]])), /by path/);
  const followed = bridgeImports(new Map([["src/b.ts", "const l = await import(new URL(\"./other.js\", import.meta.resolve(\"wireweave\")).href);"]]));
  assert.deepEqual([...importGraph(base.files, followed).graph], ["src/other.js"]);
  assert.throws(() => bridgeImports(new Map([["src/c.ts", "const l = await import(somewhere(\"wireweave\"));"]])), /cannot follow/);
  const sample = 'export const WIRE = new Set([\n  "src/a.js",\n  "src/wireweave.js"\n]);';
  assert.equal(addToWire(sample, ["src/z.js", "src/a.js", "src/b.js"]), 'export const WIRE = new Set([\n  "src/a.js",\n  "src/b.js",\n  "src/z.js",\n  "src/wireweave.js"\n]);');
  assert.throws(() => addToWire("nothing", ["src/x.js"]), /no known end/);
  console.log("WIREWEAVE_GRAPH_SELF_TEST_OK");
}

export function addToWire(text, names) {
  const marker = '  "src/wireweave.js"\n]);';
  assert.ok(text.includes(marker), "the wire list has no known end");
  const fresh = [...new Set(names)].filter((name) => !text.includes('"' + name + '"')).sort();
  return text.replace(marker, fresh.map((name) => '  "' + name + '",\n').join("") + marker);
}

function classify() {
  const state = snapshot(process.cwd());
  const names = [...unclassified(state.graph), ...unlisted(record(), state.graph)];
  if (names.length === 0) return console.log("WIREWEAVE_GRAPH_CLASSIFIED none");
  const file = "scripts/lib/wireweave-wire.mjs";
  writeFileSync(file, addToWire(readFileSync(file, "utf8"), names));
  console.log("WIREWEAVE_GRAPH_CLASSIFIED " + names.join(",") + " as wire");
}

function main() {
  const state = snapshot(process.cwd());
  assert.deepEqual(state.unknown, [], "imports the graph cannot follow: " + state.unknown.join(", "));
  assert.deepEqual(unclassified(state.graph), [], "loaded files neither wire nor quiet in scripts/lib/wireweave-wire.mjs: " + unclassified(state.graph).join(", "));
  assert.deepEqual([...WIRE].filter((name) => QUIET.has(name)), [], "files listed both wire and quiet");
  const specifiers = new Set(bridgeImports(bridgeSources(process.cwd())).map((use) => use.specifier));
  const records = record();
  assert.ok(records.some((item) => item.parent.includes("/dist/")), "the load recorded no bridge import");
  const problems = missed(records, state.graph, specifiers);
  assert.deepEqual(problems, [], problems.join("; "));
  const reduced = new Set(state.graph);
  const loadedChild = records.find((item) => item.parent.includes("/node_modules/wireweave/") && inside(item.parent) !== BARREL && state.graph.has(inside(item.parent)));
  reduced.delete(inside(loadedChild.url));
  assert.ok(missed(records, reduced, specifiers).length > 0, "removing a loaded file from the graph went unnoticed");
  const notListed = unlisted(records, state.graph);
  assert.deepEqual(notListed, [], "files loaded at runtime but unclassified: " + notListed.join(", "));
  assert.deepEqual([...state.graph].filter((name) => BARREL_ONLY.has(name)), [], "files the bridge uses listed as barrel only");
  console.log("WIREWEAVE_GRAPH_OK roots=" + [...state.roots].sort().join(",") + " wire=" + [...state.graph].filter((name) => WIRE.has(name)).length + " quiet=" + [...state.graph].filter((name) => QUIET.has(name)).length + " graph=" + state.graph.size + " files=" + state.files.size + " loads=" + records.length);
}

if (process.argv[1]?.endsWith("wireweave-graph-check.mjs")) {
  if (process.argv.includes("--self-test")) selfTest();
  else if (process.argv.includes("--classify")) classify();
  else main();
}
