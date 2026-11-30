import assert from "node:assert/strict";
import { PlayLimiter } from "../dist/soundboard/enforce.js";

const RECEIVE = [["A", 0, "ok"], ["A", 1400, "cooldown", 1100], ["A", 1500, "ok"], ["B", 1600, "ok"], ["A", 4000, "ok"], ["B", 4100, "ok"], ["C", 5000, "ok"], ["A", 6600, "busy", 3400], ["B", 6700, "busy", 3300], ["C", 7600, "busy", 2400], ["D", 8000, "busy", 2000], ["A", 9900, "busy", 100], ["D", 10000, "ok"], ["A", 10001, "busy", 1499], ["B", 10100, "busy", 1400]];
const SEND = [["A", 0, "ok"], ["A", 2400, "cooldown", 100], ["A", 2500, "ok"]];

export function run(makeLimiter) {
  const bad = [];
  const check = (name, list, slack) => {
    const limiter = makeLimiter();
    for (const [who, at, want, wait] of list) {
      const verdict = limiter.check(who, at, slack);
      const got = verdict.ok ? "ok" : verdict.reason;
      if (verdict.ok) limiter.admit(who, at);
      if (got !== want || (wait !== undefined && verdict.waitMs !== wait)) bad.push(name + " " + who + "@" + String(at) + " gave " + got + (verdict.ok ? "" : " wait " + String(verdict.waitMs)));
    }
  };
  check("receive", RECEIVE, 1000);
  check("send", SEND, 0);
  const exempt = makeLimiter();
  for (const who of ["owner", "admin", "bridge"]) {
    exempt.admit(who, 100000);
    const verdict = exempt.check(who, 100500, 1000);
    if (verdict.ok) bad.push(who + " was exempt from the cooldown");
  }
  const shared = makeLimiter();
  for (let index = 0; index < 6; index += 1) shared.admit("discord-user-" + String(index), 200000 + index * 1000);
  if (shared.check("bridge", 206000, 1000).ok) bad.push("six plays from different senders did not fill the room");
  return bad;
}

const mutants = {
  "no slack on receive": () => { const real = new PlayLimiter(); return { check: (who, at) => real.check(who, at, 0), admit: (who, at) => real.admit(who, at) }; },
  "no room cap": () => { const real = new PlayLimiter({ cooldownMs: 2500, windowMs: 10000, maxPlays: 1000 }); return { check: (who, at, slack) => real.check(who, at, slack), admit: (who, at) => real.admit(who, at) }; },
  "window boundary inclusive": () => { const real = new PlayLimiter({ cooldownMs: 2500, windowMs: 10001, maxPlays: 6 }); return { check: (who, at, slack) => real.check(who, at, slack), admit: (who, at) => real.admit(who, at) }; },
  "refused plays admitted": () => { const real = new PlayLimiter(); return { check: (who, at, slack) => { const verdict = real.check(who, at, slack); if (!verdict.ok) real.admit(who, at); return verdict; }, admit: (who, at) => real.admit(who, at) }; },
  "owner exempt": () => { const real = new PlayLimiter(); return { check: (who, at, slack) => (who === "owner" ? { ok: true } : real.check(who, at, slack)), admit: (who, at) => real.admit(who, at) }; },
  "no wait value": () => { const real = new PlayLimiter(); return { check: (who, at, slack) => { const verdict = real.check(who, at, slack); return verdict.ok ? verdict : { ...verdict, waitMs: 0 }; }, admit: (who, at) => real.admit(who, at) }; }
};

if (process.argv.includes("--self-test")) {
  for (const [name, make] of Object.entries(mutants)) assert.ok(run(make).length > 0, "the mutant '" + name + "' was not caught");
  console.log("LIMITER_VECTORS_SELF_TEST_OK " + String(Object.keys(mutants).length));
} else {
  const bad = run(() => new PlayLimiter());
  for (const line of bad) console.log("FAIL " + line);
  console.log(bad.length ? "LIMITER_VECTORS_FAIL " + String(bad.length) : "LIMITER_VECTORS_OK receive " + String(RECEIVE.length) + " send " + String(SEND.length));
  process.exit(bad.length ? 1 : 0);
}
