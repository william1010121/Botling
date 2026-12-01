import assert from "node:assert/strict";
import { test } from "node:test";
import { compare, runRules } from "./check.mjs";
import rule from "./rules/hub-members.mjs";

const botPath = "desktop/src/core/bot.ts";
const optionsPath = "desktop/src/core/server/options.ts";
const bridgePath = "desktop/src/core/bot/bridge.ts";
const results = (files) => runRules([rule], files);
const compareTo = (before, after) => compare([rule], results(after), { rules: { [rule.id]: results(before)[rule.id].counts } });

test("ratchets hub members and forwarders independently of line breaks", () => {
  const before = [
    { path: botPath, text: "class Bot { worker = new Worker(); task() { this.start(); this.stop(); } }" },
    { path: optionsPath, text: "interface CoreOptions { run(): void }" },
  ];
  const after = [
    { path: botPath, text: "class Bot { worker = new Worker(); task() {\n return this.worker.task();\n } extra() {} }" },
    { path: optionsPath, text: "interface CoreOptions { run(): void; extra: number }" },
  ];
  assert.deepEqual(compareTo(before, after).regressions.map(({ key, was, now }) => [key, was, now]), [
    ["Bot|members", 2, 3], ["Bot|forwarders", 0, 1], ["CoreOptions|members", 1, 2],
  ]);
});

test("taking a whole host in a different file fails even when the total falls or stays flat", () => {
  const before = [{ path: botPath, text: "class Bridge { constructor(private host: Bot) {} }" }];
  const after = [{ path: bridgePath, text: 'import type { Bot as Owner } from "../bot"; class Bridge { constructor(private host: Readonly<Owner> | null) {} }' }];
  const [finding] = compareTo(before, after).regressions;
  assert.equal(finding.key, "whole-host|" + bridgePath);
  assert.equal(finding.now, 1);
  assert.deepEqual(compareTo(before, [
    { path: bridgePath, text: "class Bridge { constructor(private host: Readonly<Pick<Bot, 'id'>>) {} }" },
  ]).regressions, []);
});
