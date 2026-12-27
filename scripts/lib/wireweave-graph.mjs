import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";

export const PACKAGE = "wireweave";
export const BARREL = "src/index.js";
export const OPAQUE_ALLOWED = new Set(["src/lane-worker.js:moduleUrl"]);
export const COMPUTED_IMPORTS = new Map([["src/direct.js:name", "src/port-map.js"]]);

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

const RESOLVED = 'import.meta.resolve("' + PACKAGE + '")';

export function importsOf(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = [];
  const opaque = [];
  const deep = [];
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
      const argument = node.arguments[0]?.getText(tree) ?? "";
      if (text !== null) found.push({ specifier: text, names: [], all: true });
      else if (!argument.includes(RESOLVED)) opaque.push(file + ":" + argument);
    } else if (ts.isNewExpression(node) && node.expression.getText(tree) === "URL" && node.arguments?.[1]?.getText(tree) === RESOLVED) {
      const text = literal(node.arguments[0]);
      if (text === null) opaque.push(file + ":" + node.arguments[0].getText(tree));
      else deep.push(posix.join(posix.dirname(BARREL), text));
    } else if (ts.isNewExpression(node) && node.expression.getText(tree) === "URL" && node.arguments?.[1]?.getText(tree) === "import.meta.url") {
      const text = literal(node.arguments[0]);
      if (text === null) opaque.push(file + ":" + node.arguments[0].getText(tree));
      else found.push({ specifier: text, names: [], all: true });
    }
    ts.forEachChild(node, visit);
  })(tree);
  return { found, opaque, deep };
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
    const { found, opaque, deep } = importsOf(file, source);
    for (const target of deep) uses.push({ file, specifier: PACKAGE, names: [], all: false, target });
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
    if (use.target) { roots.add(use.target); continue; }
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
    for (const item of parsed.opaque) {
      if (COMPUTED_IMPORTS.has(item)) queue.push(COMPUTED_IMPORTS.get(item));
      else opaque.add(item);
    }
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
  return { files, ...importGraph(files, bridgeImports(bridgeSources(repository))) };
}
