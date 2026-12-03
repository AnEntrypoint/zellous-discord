import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";

const seen = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.includes("/node_modules/wireweave/")) seen.push({ specifier, parent: context.parentURL ?? "", url: result.url });
    return result;
  }
});
process.on("exit", () => { writeFileSync(process.env.ZDB_GRAPH_RECORD, JSON.stringify(seen)); });
