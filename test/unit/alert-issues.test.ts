import test from "node:test";
import assert from "node:assert/strict";
import { syncIssue, type Condition, type Gh, type IssueOptions, type KindState } from "../../scripts/lib/issues.mjs";

const options: IssueOptions = { labelPrefix: "alert:", baseLabel: "alert", titlePrefix: "[alert] ", clearChecks: 3 };
const cond = (firing: boolean | null, details: Record<string, unknown> = { relays: 2 }): Condition => ({ kind: "relays-below-quorum", firing, title: "Relays below quorum", details, runbook: "7" });

function fakeGh(initial: Array<{ number: number; title: string; body: string }> = []) {
  const calls: string[][] = [];
  const open = [...initial];
  let next = 100;
  const gh: Gh = (args) => {
    calls.push(args);
    const [group, verb] = args;
    if (group === "label") return "";
    if (verb === "list") return JSON.stringify(open);
    if (verb === "create") { const number = next++; open.push({ number, title: args[args.indexOf("--title") + 1], body: args[args.indexOf("--body") + 1] }); return "https://github.com/AnEntrypoint/zellous-discord/issues/" + String(number) + "\n"; }
    if (verb === "edit") { const found = open.find((item) => item.number === Number(args[2])); if (found) found.body = args[args.indexOf("--body") + 1]; return ""; }
    if (verb === "close") { const index = open.findIndex((item) => item.number === Number(args[2])); if (index >= 0) open.splice(index, 1); return ""; }
    return "";
  };
  return { gh, calls, open, issueCalls: () => calls.filter((call) => call[0] === "issue").map((call) => call[1]) };
}

test("a firing alert opens exactly one issue and later checks with the same details do nothing", () => {
  const h = fakeGh();
  let state: Partial<KindState> | undefined;
  const first = syncIssue(h.gh, options, cond(true), state, 1_000_000);
  state = first.state;
  assert.equal(first.action, "created");
  assert.equal(h.open.length, 1);
  assert.ok(h.open[0].title.startsWith("[alert] Relays below quorum"));
  assert.match(h.open[0].body, /zdb-alert kind=relays-below-quorum/);
  const before = h.calls.length;
  for (let minute = 1; minute <= 5; minute += 1) state = syncIssue(h.gh, options, cond(true), state, 1_000_000 + minute * 60000).state;
  assert.equal(h.calls.length, before, "an unchanged alert must not call GitHub at all");
  assert.equal(h.open.length, 1);
});

test("changed details edit the same issue instead of opening another, and an old issue is refreshed after six hours", () => {
  const h = fakeGh();
  let state = syncIssue(h.gh, options, cond(true, { relays: 2 }), undefined, 1_000_000).state;
  const changed = syncIssue(h.gh, options, cond(true, { relays: 1 }), state, 1_060_000);
  assert.equal(changed.action, "updated");
  assert.equal(h.open.length, 1);
  assert.ok(h.issueCalls().includes("edit"));
  state = changed.state;
  const stale = syncIssue(h.gh, options, cond(true, { relays: 1 }), state, 1_060_000 + 7 * 3600000);
  assert.equal(stale.action, "updated");
  assert.equal(h.issueCalls().filter((verb) => verb === "create").length, 1);
});

test("a lost state file finds the open issue by its label instead of creating a second one, and duplicates are closed", () => {
  const body = "<!-- zdb-alert kind=relays-below-quorum hash=old -->";
  const h = fakeGh([{ number: 7, title: "[alert] Relays below quorum", body }, { number: 9, title: "[alert] Relays below quorum", body }]);
  const out = syncIssue(h.gh, options, cond(true), undefined, 1_000_000);
  assert.equal(out.state.issue, 7);
  assert.deepEqual(h.open.map((item) => item.number), [7]);
  assert.equal(h.issueCalls().filter((verb) => verb === "create").length, 0);
});

test("a clear condition closes the issue only after the debounce, and a flap resets it", () => {
  const h = fakeGh();
  let state: Partial<KindState> | undefined = syncIssue(h.gh, options, cond(true), undefined, 1_000_000).state;
  let step = syncIssue(h.gh, options, cond(false), state, 1_060_000);
  assert.equal(step.action, "clearing");
  state = syncIssue(h.gh, options, cond(true), step.state, 1_120_000).state;
  assert.equal((state as KindState).clearChecks, 0, "firing again must reset the debounce");
  for (let minute = 3; minute <= 4; minute += 1) { step = syncIssue(h.gh, options, cond(false), state, 1_000_000 + minute * 60000); state = step.state; assert.equal(step.action, "clearing"); }
  step = syncIssue(h.gh, options, cond(false), state, 1_000_000 + 5 * 60000);
  assert.equal(step.action, "closed");
  assert.equal(h.open.length, 0);
  assert.equal(step.state.issue, null);
});

test("an unknown condition (the service cannot be reached) never opens or closes anything", () => {
  const h = fakeGh([{ number: 5, title: "x", body: "<!-- zdb-alert -->" }]);
  const out = syncIssue(h.gh, options, cond(null), { issue: 5, clearChecks: 2 }, 1_000_000);
  assert.equal(out.action, "unknown");
  assert.equal(h.calls.length, 0);
  assert.equal(out.state.clearChecks, 2);
});

test("a clear condition with no issue and no state does not call GitHub every minute, only every thirty minutes", () => {
  const h = fakeGh();
  let state: Partial<KindState> | undefined;
  for (let minute = 0; minute < 29; minute += 1) state = syncIssue(h.gh, options, cond(false), state, 10_000_000 + minute * 60000).state;
  const lookups = h.issueCalls().length;
  assert.ok(lookups <= 1, "lookups " + String(lookups));
});

test("a probe prefix keeps probe issues apart from real ones", () => {
  const h = fakeGh();
  const probe: IssueOptions = { labelPrefix: "alert-probe:", baseLabel: "alert-probe", titlePrefix: "[PROBE] ", clearChecks: 1 };
  syncIssue(h.gh, probe, cond(true), undefined, 1_000_000);
  const list = h.calls.find((call) => call[1] === "list") as string[];
  assert.equal(list[list.indexOf("--label") + 1], "alert-probe:relays-below-quorum");
  assert.ok(h.open[0].title.startsWith("[PROBE] "));
});

test("a lost state file adopts the issue's own update time, so an unchanged alert is not rewritten", () => {
  const first = fakeGh();
  const created = syncIssue(first.gh, options, cond(true), undefined, 5_000_000);
  const h = fakeGh([{ number: 7, title: "x", body: first.open[0].body }]);
  const out = syncIssue(h.gh, options, cond(true), undefined, 5_000_000 + 60000);
  assert.equal(out.action, "unchanged");
  assert.ok(!h.issueCalls().includes("edit"));
  assert.equal(created.action, "created");
});
