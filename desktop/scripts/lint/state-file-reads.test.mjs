import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/state-file-reads.mjs";

test("a direct state read fails, while a shared reader and a parse of other data pass", () => {
  const path = "desktop/src/server/state.ts";
  const text = 'state.read();\nJSON.parse(payload);\n// JSON.parse(readFileSync(file));';
  const baseline = { rules: { [rule.id]: {} } };
  const regressions = (input) => compare([rule], runRules([rule], [{ path, text: input }]), baseline).regressions;
  assert.deepEqual(regressions(text), []);
  const [finding] = regressions(text + '\nJSON.parse(\n fs.readFileSync(file, "utf8"),\n);');
  assert.equal(finding.now, 1);
  assert.equal(finding.findings[0].line, 4);
});

function findingLines(text) {
  return rule.run([{ path: "desktop/src/core/probe.ts", text }]).violations.map(({ line }) => line);
}

test("parses whole files through read aliases, namespaces and string wrappers", () => {
  assert.deepEqual(findingLines([
    'import { readFileSync as load } from "node:fs";',
    'import * as disk from "fs";',
    'import fs from "node:fs";',
    'JSON.parse(load(path).toString("utf8"));',
    'JSON.parse(disk.readFileSync(path) as string);',
    'JSON.parse(String(fs.readFileSync(path)));',
    'JSON.parse(String((load(path) as Buffer).toString()));',
  ].join("\n")), [4, 5, 6, 7]);
});

test("tracks initializers and assignments in the same function across try blocks", () => {
  assert.deepEqual(findingLines([
    'import { readFileSync } from "node:fs";',
    'class State {',
    '  constructor() {',
    '    const raw = readFileSync(path);',
    '    JSON.parse(raw.toString());',
    '  }',
    '  load() {',
    '    let text: string;',
    '    try { text = readFileSync(path, "utf8"); } catch { return; }',
    '    try { return JSON.parse(text); } catch { return; }',
    '  }',
    '}',
  ].join("\n")), [5, 10]);
});

test("counts a file-local parse helper once when its argument comes from a file-local reader", () => {
  assert.deepEqual(findingLines([
    'import { readFileSync } from "node:fs";',
    'function readLegacy(fd) { return readFileSync(fd, "utf8"); }',
    'function object(text) { return JSON.parse(text); }',
    'function copy() { const text = readLegacy(fd); object(text); }',
    'function readSettings() { return object(readLegacy(fd) ?? "{}"); }',
    'function fromWire() { return object(payload); }',
  ].join("\n")), [3]);
});

test("excludes JSONL lines, unrelated imports, other scopes and overwritten reads", () => {
  assert.deepEqual(findingLines([
    'import { readFileSync } from "node:fs";',
    'import { readFileSync as other } from "./fixture";',
    'function jsonl() {',
    '  const contents = readFileSync(path, "utf8");',
    '  for (const line of contents.split("\\n")) JSON.parse(line);',
    '  contents.split("\\n").map(line => JSON.parse(line));',
    '  JSON.parse(contents.split("\\n")[0]);',
    '}',
    'function unrelated() { JSON.parse(other(path)); JSON.parse(client.readFileSync(path)); }',
    'function separate() {',
    '  let raw = readFileSync(path);',
    '  { const raw = payload; JSON.parse(raw); }',
    '  () => JSON.parse(raw);',
    '  raw = payload;',
    '  JSON.parse(raw);',
    '}',
    'function otherFunction(raw: string) { JSON.parse(raw); }',
  ].join("\n")), []);
});

test("exempts only the shared reader's inspect implementation", () => {
  const path = "desktop/src/core/state-file.ts";
  const text = [
    'import { readFileSync } from "node:fs";',
    'function inspect(fd) { const text = readFileSync(fd, "utf8"); return JSON.parse(text); }',
    'function other(fd) { return JSON.parse(readFileSync(fd, "utf8")); }',
  ].join("\n");
  assert.deepEqual(rule.run([{ path, text }]).violations.map(({ line }) => line), [3]);
  assert.deepEqual(findingLines(text), [2, 3]);
});
