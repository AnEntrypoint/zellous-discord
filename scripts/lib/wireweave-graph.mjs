import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";

export const PACKAGE = "wireweave";
export const BARREL = "src/index.js";
export const OPAQUE_ALLOWED = new Set(["src/lane-worker.js:moduleUrl"]);

export function packageFiles(root) {
  const files = new Map();
  (function walk(directory) {
    for (const name of readdirSync(join(root, directory))) {
      if (name === "node_modules" || name === ".git") continue;
      const relative = directory ? directory + "/" + name : name;
      if (statSync(join(root, relative)).isDirectory()) walk(relative);
      else files.set(relative, readFileSync(join(root, relative), "utf8"));
    }
  })("");
  return files;
}

export function importsOf(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = [];
  const opaque = [];
  const literal = (node) => (node && ts.isStringLiteralLike(node) ? node.text : null);
  const namesOf = (clause) => {
    if (!clause) return { names: [], all: false };
    if (clause.isTypeOnly) return null;
    const bindings = clause.namedBindings;
    if (clause.name || (bindings && ts.isNamespaceImport(bindings))) return { names: [], all: true };
    const values = bindings ? bindings.elements.filter((element) => !element.isTypeOnly) : [];
    if (bindings && values.length === 0 && bindings.elements.length > 0) return null;
    return { names: values.map((element) => (element.propertyName ?? element.name).text), all: false };
  };
  (function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const names = namesOf(node.importClause);
      if (names) found.push({ specifier: literal(node.moduleSpecifier), ...names });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      const clause = node.exportClause;
      const named = clause && ts.isNamedExports(clause);
      found.push({ specifier: literal(node.moduleSpecifier), names: named ? clause.elements.map((element) => (element.propertyName ?? element.name).text) : [], all: !named });
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(tree) === "require")) {
      const text = literal(node.arguments[0]);
      if (text === null) opaque.push(file + ":" + (node.arguments[0]?.getText(tree) ?? ""));
      else found.push({ specifier: text, names: [], all: true });
    } else if (ts.isNewExpression(node) && node.expression.getText(tree) === "URL" && node.arguments?.[1]?.getText(tree) === "import.meta.url") {
      const text = literal(node.arguments[0]);
      if (text === null) opaque.push(file + ":" + node.arguments[0].getText(tree));
      else found.push({ specifier: text, names: [], all: true });
    }
    ts.forEachChild(node, visit);
  })(tree);
  return { found, opaque };
}

export function barrelExports(source) {
  const tree = ts.createSourceFile(BARREL, source, ts.ScriptTarget.Latest, true);
  const byName = new Map();
  const statements = [];
  for (const node of tree.statements) {
    statements.push(node.getText(tree).replace(/\s+/g, " "));
    if (!ts.isExportDeclaration(node) || !node.moduleSpecifier || !node.exportClause) continue;
    const target = posix.join("src", node.moduleSpecifier.text);
    if (ts.isNamespaceExport(node.exportClause)) byName.set(node.exportClause.name.text, target);
    else for (const element of node.exportClause.elements) byName.set(element.name.text, target);
  }
  return { byName, statements };
}

function exportTarget(manifest, specifier) {
  const key = specifier === PACKAGE ? "." : "." + specifier.slice(PACKAGE.length);
  const target = manifest.exports?.[key];
  if (typeof target !== "string") throw new Error("wireweave exports no " + key);
  return posix.normalize(target);
}

export function bridgeImports(sources) {
  const uses = [];
  for (const [file, source] of sources) {
    const { found, opaque } = importsOf(file, source);
    for (const use of found) if (use.specifier === PACKAGE || use.specifier?.startsWith(PACKAGE + "/")) uses.push({ file, ...use });
    if (source.includes("node_modules/" + PACKAGE)) throw new Error(file + " reads wireweave by path, which the import graph cannot follow");
    for (const item of opaque) if (item.includes(PACKAGE)) throw new Error("an import the graph cannot follow: " + item);
  }
  return uses;
}

export function importGraph(files, uses) {
  const manifest = JSON.parse(files.get("package.json"));
  const barrel = barrelExports(files.get(BARREL) ?? "");
  const roots = new Set();
  let wholeBarrel = false;
  for (const use of uses) {
    const target = exportTarget(manifest, use.specifier);
    if (target !== BARREL) { roots.add(target); continue; }
    if (use.all) wholeBarrel = true;
    for (const name of use.names) {
      const module = barrel.byName.get(name);
      if (!module) throw new Error("wireweave index.js exports no " + name + " (imported by " + use.file + ")");
      roots.add(module);
    }
  }
  if (wholeBarrel) roots.add(BARREL);
  const graph = new Set();
  const opaque = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.pop();
    if (graph.has(file)) continue;
    const source = files.get(file);
    if (source === undefined) throw new Error("the graph reaches a missing wireweave file: " + file);
    graph.add(file);
    if (!/\.m?js$/.test(file)) continue;
    const parsed = importsOf(file, source);
    for (const item of parsed.opaque) opaque.add(item);
    for (const use of parsed.found) if (use.specifier?.startsWith(".")) queue.push(posix.join(posix.dirname(file), use.specifier));
  }
  const unknown = [...opaque].filter((item) => !OPAQUE_ALLOWED.has(item));
  return { roots, graph, unknown };
}

export function bridgeSources(repository, directory = "src") {
  const sources = new Map();
  (function walk(relative) {
    if (!existsSync(join(repository, relative))) return;
    for (const name of readdirSync(join(repository, relative))) {
      const path = relative + "/" + name;
      if (statSync(join(repository, path)).isDirectory()) walk(path);
      else if (/\.(ts|mjs)$/.test(name) && !name.endsWith(".d.ts")) sources.set(path, readFileSync(join(repository, path), "utf8"));
    }
  })(directory);
  return sources;
}

export function snapshot(repository) {
  const files = packageFiles(join(repository, "node_modules", PACKAGE));
  return { files, ...importGraph(files, bridgeImports(bridgeSources(repository))), lock: JSON.parse(readFileSync(join(repository, "package-lock.json"), "utf8")) };
}

const digest = (text) => createHash("sha256").update(text).digest("hex");

function lockWithoutPackage(lock) {
  const packages = Object.fromEntries(Object.entries(lock.packages ?? {}).filter(([key]) => key !== "node_modules/" + PACKAGE).map(([key, value]) => [key, key === "" ? { ...value, dependencies: { ...value.dependencies, [PACKAGE]: "pin" } } : value]));
  return JSON.stringify(packages);
}

function manifestTouched(before, after) {
  const old = JSON.parse(before);
  const next = JSON.parse(after);
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const key of ["type", "main", "dependencies", "peerDependencies", "optionalDependencies"]) if (!same(old[key], next[key])) return "package.json changes " + key;
  for (const [key, value] of Object.entries(old.exports ?? {})) if (!same(value, next.exports?.[key])) return "package.json changes the export " + key;
  return "";
}

export function chooseFollow(before, after) {
  const names = new Set([...before.files.keys(), ...after.files.keys()]);
  const changed = [...names].filter((name) => digest(before.files.get(name) ?? "\0absent") !== digest(after.files.get(name) ?? "\0absent")).sort();
  const reasons = [];
  for (const name of changed) {
    if (name === "package.json") {
      const why = manifestTouched(before.files.get(name), after.files.get(name));
      if (why) reasons.push(why);
    } else if (before.graph.has(name) || after.graph.has(name)) {
      reasons.push("the bridge loads " + name);
    } else if (name === BARREL) {
      const next = new Set(barrelExports(after.files.get(name) ?? "").statements);
      if (!barrelExports(before.files.get(name) ?? "").statements.every((statement) => next.has(statement))) reasons.push("index.js changes or drops an existing statement");
    }
  }
  if (lockWithoutPackage(before.lock) !== lockWithoutPackage(after.lock)) reasons.push("package-lock.json changes another package");
  for (const item of [...before.unknown, ...after.unknown]) reasons.push("an import the graph cannot follow: " + item);
  return { choice: reasons.length === 0 ? "cheap" : "full", changed, reasons: [...new Set(reasons)] };
}
