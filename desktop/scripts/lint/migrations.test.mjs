// Seed tests for the migration ledger rule (node --test scripts/lint/migrations.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadFiles } from "./lib.mjs";
import rule, { adviceFor, docProblem, DOC_END, DOC_START, editEntryLine, evaluate, globToRegExp, parseHistory, planUpdate, renderDoc, validateEntries } from "./rules/migrations.mjs";

const entry = (over = {}) => ({
  id: "old-thing", count: 2, status: "open", concept: "thing",
  old: { pattern: "oldThing\\(", globs: ["desktop/src/**"] },
  new: "newThing()", ownerCards: ["C1"], started: "2026-12-01", trigger: "when done", ...over,
});
const file = (p, text) => ({ path: p, text });
const two = file("desktop/src/a.ts", "oldThing(1);\noldThing(2);\n");
const messages = (r) => r.problems.map((p) => p.message).join("\n");

test("a count above the stored number fails and names the sites", () => {
  const r = evaluate([entry()], [file("desktop/src/a.ts", "oldThing();\noldThing();\noldThing();\n")]);
  assert.equal(r.problems.length, 1);
  assert.match(messages(r), /grew 2 -> 3/);
  assert.match(messages(r), /desktop\/src\/a\.ts:3/);
});

test("the same or a lower count passes; test files are not counted", () => {
  assert.deepEqual(evaluate([entry()], [two]).problems, []);
  assert.deepEqual(evaluate([entry()], [two, file("desktop/test/unit/a.test.ts", "oldThing();oldThing();oldThing();")]).problems, []);
  assert.deepEqual(evaluate([entry({ count: 9 })], [two]).problems, []);
});

test("a third form for a concept fails; a closed entry does not hold the concept", () => {
  const a = entry();
  const b = entry({ id: "other", old: { pattern: "otherThing\\(", globs: ["**"] } });
  assert.match(messages({ problems: validateEntries([a, b]) }), /concept "thing" already has an unfinished migration \(old-thing\)/);
  const closed = entry({ id: "done", status: "closed", count: 0 });
  assert.deepEqual(validateEntries([closed, b]), []);
  assert.match(messages({ problems: validateEntries([a, { ...a }]) }), /duplicate id/);
});

test("an open entry without owner cards fails; so does a bounded one without a boundary", () => {
  assert.match(messages({ problems: validateEntries([entry({ ownerCards: [] })]) }), /needs `ownerCards`/);
  assert.match(messages({ problems: validateEntries([entry({ ownerCards: undefined })]) }), /ownerCards/);
  assert.match(messages({ problems: validateEntries([entry({ ownerCards: ["a later card"] })]) }), /ownerCards/);
  assert.match(messages({ problems: validateEntries([entry({ status: "bounded" })]) }), /needs a `boundary`/);
  assert.deepEqual(validateEntries([entry({ status: "bounded", ownerCards: [], boundary: "lifecycle code keeps it" })]), []);
});

test("a closed entry fails on one new match of the old form", () => {
  const closed = entry({ status: "closed", count: 0 });
  assert.deepEqual(evaluate([closed], [file("desktop/src/a.ts", "newThing();")]).problems, []);
  const r = evaluate([closed], [file("desktop/src/a.ts", "x;\noldThing();\n")]);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].file, "desktop/src/a.ts");
  assert.equal(r.problems[0].line, 2);
  assert.match(r.problems[0].message, /closed migration "old-thing": its old form is back/);
  assert.match(messages({ problems: validateEntries([entry({ status: "closed", count: 3 })]) }), /closed migration has count 0/);
});

test("a malformed ledger fails instead of counting as zero", () => {
  assert.match(messages({ problems: validateEntries([null]) }), /not an object/);
  assert.match(messages({ problems: validateEntries([entry({ old: { pattern: "(", globs: ["**"] } })]) }), /bad pattern/);
  assert.match(messages({ problems: validateEntries([entry({ old: { ratchet: "no-such-rule" } })]) }), /unknown ratchet/);
  assert.match(messages({ problems: validateEntries([entry({ old: { pattern: "x", globs: [] } })]) }), /globs/);
  assert.match(messages({ problems: validateEntries([entry({ old: { pattern: "x", globs: ["**"], flags: "g" } })]) }), /flags/);
  assert.match(messages({ problems: validateEntries([entry({ count: -1 })]) }), /count/);
  assert.match(messages({ problems: validateEntries([entry({ status: "paused" })]) }), /status/);
  assert.match(messages({ problems: validateEntries([entry({ started: "yesterday" })]) }), /started/);
  // a broken entry is reported once and not evaluated
  assert.equal(evaluate([entry({ old: { pattern: "(", globs: ["**"] } })], [two]).rows.length, 0);
});

test("a ratchet entry sums the ratchet's counts, optionally by key or key prefix", () => {
  const files = [file("desktop/src/core/x.ts", "Effect.sync(() => 1);\nEffect.sync(() => 2);\nEffect.runPromise(p);\n")];
  const all = evaluate([entry({ old: { ratchet: "effect-boundary" }, count: 3 })], files);
  assert.deepEqual(all.problems, []);
  assert.equal(all.rows[0].now, 3);
  assert.match(messages(evaluate([entry({ old: { ratchet: "effect-boundary" }, count: 2 })], files)), /grew 2 -> 3/);
  assert.equal(evaluate([entry({ old: { ratchet: "effect-boundary:effect-sync" } })], files).rows[0].now, 2);
  assert.equal(evaluate([entry({ old: { ratchet: "effect-boundary:run-*" } })], files).rows[0].now, 1);
});

test("globs: ** crosses folders, * does not", () => {
  assert.ok(globToRegExp("desktop/src/**").test("desktop/src/core/a.ts"));
  assert.ok(globToRegExp("**/a.ts").test("a.ts"));
  assert.ok(globToRegExp("desktop/src/*.ts").test("desktop/src/a.ts"));
  assert.ok(!globToRegExp("desktop/src/*.ts").test("desktop/src/core/a.ts"));
  assert.ok(!globToRegExp("a.b").test("axb"));
});

test("the document is generated: stale, missing or current", () => {
  const entries = [entry()];
  const doc = `intro\n${DOC_START}\n${renderDoc(entries)}\n${DOC_END}\nrest`;
  assert.equal(docProblem(doc, entries), null);
  assert.match(docProblem(doc, [entry({ count: 1 })]), /out of date/);
  assert.match(docProblem("no markers", entries), /missing its generated section/);
  assert.match(docProblem(null, entries), /missing its generated section/);
});

test("update lowers counts, closes an open entry at 0, and never raises", () => {
  const text = '{ "id": "a", "count": 5, "status": "open",\n  "x": 1 }\n{ "id": "b", "count": 4, "status": "bounded",\n}\n{ "id": "c", "count": 3, "status": "open",\n}\n';
  const rows = [
    { entry: entry({ id: "a", count: 5 }), now: 0 },
    { entry: entry({ id: "b", count: 4, status: "bounded" }), now: 0 },
    { entry: entry({ id: "c", count: 3 }), now: 3 },
  ];
  const plan = planUpdate(text, rows);
  assert.match(plan.text, /"id": "a", "count": 0, "status": "closed"/);
  assert.match(plan.text, /"id": "b", "count": 0, "status": "bounded"/);
  assert.match(plan.text, /"id": "c", "count": 3, "status": "open"/);
  assert.deepEqual(plan.changes.map((c) => c.id), ["a", "b"]);
  assert.equal(planUpdate(text, [{ entry: entry({ id: "zzz", count: 5 }), now: 1 }]).error?.includes("first line"), true);
  assert.equal(editEntryLine(text, "a", 7, "open")?.includes('"count": 7'), true);
});

test("stale advice: 14 days without a count change is advised, never a failure", () => {
  const log = ["@2000000", '-    { "id": "a", "count": 9, "status": "open",', '+    { "id": "a", "count": 8, "status": "open",', "@1000000", '+    { "id": "a", "count": 9, "status": "open",', '+    { "id": "b", "count": 1, "status": "open",', ""].join("\n");
  const moved = parseHistory(log);
  assert.equal(moved.get("a"), 2000000);
  assert.equal(moved.get("b"), 1000000);
  const rows = [{ entry: entry({ id: "a", count: 8 }), now: 8 }, { entry: entry({ id: "b", count: 1 }), now: 1 }];
  const day = 86400;
  assert.deepEqual(adviceFor(rows, moved, 2000000 + 13 * day).map((a) => a.message.slice(0, 3)), ["\"b\""]);
  const at14 = adviceFor(rows, moved, 2000000 + 14 * day);
  assert.equal(at14.length, 2);
  assert.match(at14[0].message, /has not moved for 14 days/);
  assert.equal(adviceFor([{ entry: entry({ id: "a", count: 8 }), now: 3 }], new Map(), 0)[0].message.includes("can go down 8 -> 3"), true);
});

test("the shipped ledger is valid, its document is current, and the tree passes", () => {
  const result = rule.run(loadFiles(), {});
  assert.deepEqual(result.hard, []);
  assert.deepEqual(result.counts, {});
});
