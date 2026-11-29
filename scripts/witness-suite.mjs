import { execFileSync } from "node:child_process";

const part = process.argv.includes("--live") ? "b" : "offline";
execFileSync("node", ["scripts/final-window.mjs", "--part=" + part], { stdio: "inherit", timeout: 3600000 });
console.log("WITNESS_SUITE_PASS " + (part === "b" ? "live" : "offline"));
