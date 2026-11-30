const entries = [
  { name: "typecheck",windows: ["offline"] },
  { name: "lint",windows: ["offline"] },
  { name: "build",windows: ["offline"] },
  { name: "unit",windows: ["offline"] },
  { name: "integration",windows: ["offline"] },
  { name: "config:check",windows: ["offline"] },
  { name: "intent:guard",windows: ["offline"] },
  { name: "intent:red-check",windows: ["offline"] },
  { name: "spec:alignment",windows: ["offline"] },
  { name: "spec:red-check",windows: ["offline"] },
  { name: "live:alignment",args: ["--offline"],windows: ["offline"] },
  { name: "alignment:red-check",windows: ["offline"] },
  { name: "discover:red-check",windows: ["offline"] },
  { name: "source:red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "presence:red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "cleanup:red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "channel-root:red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "text:red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "voice:red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "live:restart",args: ["--self-test"],windows: ["offline"] },
  { name: "ui:marker-red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "voice:bridge",args: ["--self-test"],windows: ["offline"] },
  { name: "voice:witness",args: ["--self-test"],windows: ["offline"] },
  { name: "voice:proof",args: ["--self-test"],windows: ["offline"] },
  { name: "voice:rail-witness",args: ["--self-test"],windows: ["offline"] },
  { name: "restart:resume",args: ["--self-test"],windows: ["offline"] },
  { name: "voice:proof-red-check",args: ["--self-test"],windows: ["offline"] },
  { name: "attribution:witness",args: ["--self-test"],windows: ["offline"] },
  { name: "profile:witness",args: ["--self-test"],windows: ["offline"] },
  { name: "tag:witness",args: ["--self-test"],windows: ["offline"] },
  { name: "pin:drift",args: ["--self-test"],windows: ["offline"] },
  { name: "pin:follow-pr", args: ["--self-test"], windows: ["offline"] },
  { name: "forum:witness",args: ["--self-test"],windows: ["offline"] },
  { name: "relay:heal",args: ["--self-test"],windows: ["offline"] },
  { name: "discover:query",args: ["--self-test"],windows: ["offline"] },
  { name: "secret:scan",windows: ["offline"] },
  { name: "secret:red-check",windows: ["offline"] },
  { name: "npm audit --omit=dev --audit-level=high",command: "npm",commandArgs: ["audit", "--omit=dev", "--audit-level=high"],windows: ["offline"] },
  { name: "voice:red-check",windows: ["a"] },
  { name: "serve:check",windows: ["a"] },
  { name: "publish:probe", args: ["--self-test"], windows: ["offline"] },
  { name: "publish:probe",windows: ["a"] },
  { name: "chaos:probe", args: ["--self-test"], windows: ["offline"] },
  { name: "chaos:probe",windows: ["chaos"], live: true },
  { name: "watchdog", args: ["--self-test"], windows: ["offline"] },
  { name: "watchdog:probe",windows: ["a"] },
  { name: "alert-issues", args: ["--self-test"], windows: ["offline"] },
  { name: "clip:witness", args: ["--self-test"], windows: ["offline"] },
  { name: "clip:witness", windows: ["offline"] },
  { name: "radio:witness", args: ["--self-test"], windows: ["offline"] },
  { name: "radio:probe", args: ["--self-test"], windows: ["offline"] },
  { name: "radio:witness", windows: ["offline"] },
  { name: "sb:witness", args: ["--self-test"], windows: ["offline"] },
  { name: "sb:witness", windows: ["offline"] },
  { name: "sound:witness", args: ["--self-test"], windows: ["offline"] },
  { name: "sound:witness", windows: ["offline"] },
  { name: "alert-issues:probe",windows: ["chaos"], live: true },
  { name: "alert:probe",windows: ["a"] },
  { name: "backup:check",windows: ["a"] },
  { name: "git check-ignore -v .env",command: "git",commandArgs: ["check-ignore", "-v", ".env"],windows: ["a"] },
  { name: "discover:query",windows: ["b"],live: true },
  { name: "live:alignment",windows: ["b"],live: true },
  { name: "source:truth",windows: ["b"],live: true,browserEvidence: true },
  { name: "source:red-check",windows: ["b"],live: true },
  { name: "presence:red-check",windows: ["b"],live: true },
  { name: "snapshot:reconcile",windows: ["b"],live: true },
  { name: "live:inventory",windows: ["b"],live: true },
  { name: "snapshot:red-check",windows: ["b"],live: true },
  { name: "channel-root:red-check",windows: ["b"],live: true },
  { name: "cleanup:red-check",windows: ["b"],live: true },
  { name: "attribution:witness",windows: ["b"],live: true },
  { name: "profile:witness",windows: ["b"],live: true },
  { name: "tag:witness",windows: ["b"],live: true },
  { name: "forum:witness",windows: ["b"],live: true },
  { name: "restart:resume",windows: ["b"],live: true },
  { name: "text:marker",windows: ["b"],live: true },
  { name: "text:red-check",windows: ["b"],live: true },
  { name: "ui:marker",windows: ["b"],live: true },
  { name: "ui:marker-red-check",windows: ["b"],live: true },
  { name: "serve:check",windows: ["b"],live: true }
];

export const manifest = entries.map(function(entry) {
  const args = entry.args ?? [];
  const command = entry.command ?? "npm";
  const commandArgs = entry.commandArgs ?? ["run", entry.name, ...(args.length ? ["--", ...args] : [])];
  return { ...entry, args, command, commandArgs, id: [entry.name, ...args].join(" ") + " [" + entry.windows.join(",") + "]" };
});

export function windowEntries(part) {
  const wanted = part === "a" ? ["offline", "a"] : [part];
  return manifest.filter(function(entry) { return entry.windows.some(function(name) { return wanted.includes(name); }); });
}

export function entriesNamed(name) {
  return manifest.filter(function(entry) { return entry.name === name || entry.id === name; });
}
