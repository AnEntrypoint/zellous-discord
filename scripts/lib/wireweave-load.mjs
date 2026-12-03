import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { BARREL, barrelExports, bridgeImports, bridgeSources, snapshot } from "./wireweave-graph.mjs";

const repository = process.cwd();
const state = snapshot(repository);
const installed = join(repository, "node_modules/wireweave");
(await (async function load(directory) {
  for (const name of readdirSync(join(repository, directory))) {
    const path = directory + "/" + name;
    if (statSync(join(repository, path)).isDirectory()) await load(path);
    else if (name.endsWith(".js") && path !== "dist/cli.js") await import(pathToFileURL(join(repository, path)).href);
  }
})("dist"));
const barrel = await import("wireweave");
const exported = barrelExports(state.files.get(BARREL)).byName;
for (const use of bridgeImports(bridgeSources(repository))) {
  if (use.specifier !== "wireweave") continue;
  for (const name of use.names) {
    const direct = await import(pathToFileURL(join(installed, exported.get(name))).href);
    assert.ok(barrel[name] === direct || barrel[name] === direct[name], "index.js resolves " + name + " somewhere other than " + exported.get(name));
  }
}
for (const root of state.roots) if (root !== BARREL) await import(pathToFileURL(join(installed, root)).href);
process.exit(0);
