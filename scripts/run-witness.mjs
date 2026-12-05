import { execFileSync } from "node:child_process";
import { entriesNamed, limited, manifest, windowEntries } from "./manifest.mjs";

const argv = process.argv.slice(2);

function usage() {
  console.log("usage: npm run witness -- <name | id | --window=offline|a|b | --list>");
  console.log("names: " + [...new Set(manifest.map(function(entry) { return entry.name; }))].join(", "));
}

if (argv.includes("--list")) {
  for (const entry of manifest) console.log(entry.id + (entry.live ? " live" : ""));
} else if (argv.length === 0) {
  usage();
  process.exitCode = 2;
} else {
  const window = argv.find(function(item) { return item.startsWith("--window="); });
  const selected = window ? windowEntries(window.slice(9)) : argv.flatMap(function(name) { return entriesNamed(name); });
  if (selected.length === 0) {
    console.error("no witness named " + argv.join(" "));
    usage();
    process.exitCode = 2;
  } else {
    for (const entry of selected) {
      console.log("WITNESS " + entry.id);
      const limit = limited(entry);
      execFileSync(limit.command, limit.args, { stdio: "inherit", timeout: (limit.seconds + 60) * 1000 });
    }
  }
}
