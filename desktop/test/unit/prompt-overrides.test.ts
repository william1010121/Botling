// Hot-loaded visual-reply rule (user decision 2026-12-17): while developer mode is on, the per-turn GRAPHIC_REPLY_RULE text comes from
// `<server data dir>/prompt-overrides/graphic-reply.txt` when that file has text, read as each turn goes out; otherwise the constant.
import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GRAPHIC_REPLY_RULE } from "../../src/core/prompt-arch/words";
import { ruleAsNote } from "../../src/core/prompt-arch/notes";
import { graphicReplyRule, promptOverrideFile } from "../../src/core/prompt-arch/prompt-overrides";
import { Bot } from "../../src/core/bot";
import { mainProfile } from "../../src/core/store/workspace";
import { botPrompts } from "../../src/core/prompts";
import type { ProcessLedger } from "../../src/core/process/ledger";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

const OVERRIDE = "OVERRIDE: draw every answer as one card.";

function dataDir(text?: string): string {
  const dir = tempDir("prompt-overrides");
  if (text !== undefined) {
    mkdirSync(join(dir, "prompt-overrides"), { recursive: true });
    writeFileSync(join(dir, "prompt-overrides", "graphic-reply.txt"), text);
  }
  return dir;
}

describe("graphicReplyRule", () => {
  it("the file is <data dir>/prompt-overrides/graphic-reply.txt", () => {
    expect(promptOverrideFile("/d", "graphic-reply")).toBe(join("/d", "prompt-overrides", "graphic-reply.txt"));
  });

  it("developer mode on and a file with text: the file's text (trimmed)", () => {
    expect(graphicReplyRule(dataDir(`\n${OVERRIDE}\n`), () => true)()).toBe(OVERRIDE);
  });

  it("developer mode off, no file, an empty file, or a developer-mode throw: the constant", () => {
    expect(graphicReplyRule(dataDir(OVERRIDE), () => false)()).toBe(GRAPHIC_REPLY_RULE);
    expect(graphicReplyRule(dataDir(), () => true)()).toBe(GRAPHIC_REPLY_RULE);
    expect(graphicReplyRule(dataDir(" \n"), () => true)()).toBe(GRAPHIC_REPLY_RULE);
    expect(graphicReplyRule(dataDir(OVERRIDE), () => { throw new Error("settings"); })()).toBe(GRAPHIC_REPLY_RULE);
  });

  it("a read that fails (a folder in the file's place) is logged and falls back", () => {
    const dir = dataDir();
    mkdirSync(join(dir, "prompt-overrides", "graphic-reply.txt"), { recursive: true });
    const said: string[] = [];
    expect(graphicReplyRule(dir, () => true, (line) => said.push(line))()).toBe(GRAPHIC_REPLY_RULE);
    expect(said.join("\n")).toContain("graphic-reply.txt");
  });

  it("read at each call: an edit, a removal and developer mode turning off take effect on the next turn", () => {
    const dir = dataDir(OVERRIDE);
    let on = true;
    const rule = graphicReplyRule(dir, () => on);
    expect(rule()).toBe(OVERRIDE);
    const file = promptOverrideFile(dir, "graphic-reply");
    writeFileSync(file, "SECOND wording");
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    expect(rule()).toBe("SECOND wording");
    on = false;
    expect(rule()).toBe(GRAPHIC_REPLY_RULE);
    on = true;
    writeFileSync(file, "");
    utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
    expect(rule()).toBe(GRAPHIC_REPLY_RULE);
  });
});

describe("Bot: the visual-reply turn carries the hook's text", () => {
  const bots: Bot[] = [];
  afterEach(async () => { for (const b of bots.splice(0)) await b.shutdown({ tidy: false }).catch(() => {}); });
  function make(graphicReplyRuleHook?: () => string) {
    const folder = tempDir("prompt-overrides-bot"), profile = mainProfile(folder); mkdirSync(profile.storeDir, { recursive: true });
    writeFileSync(join(profile.storeDir, "bot.json"), JSON.stringify({ engine: "claude", model: "m", graphicMode: true }));
    const b = new Bot({ profile, deferStartup: true, ledger: fake<ProcessLedger>({ record() {}, forget() {} }),
      headConfig(_p, c) { return { ...c, command: "/never-spawn", cwd: folder, allowedTools: [] }; },
      prompts: (e, heads) => botPrompts({ profile, engine: e, heads }),
      emit() {}, log() {}, idleMs: 600000, approvalTimeoutMs: 1000, interruptGraceMs: 10,
      ...(graphicReplyRuleHook ? { graphicReplyRule: graphicReplyRuleHook } : {}) });
    bots.push(b);
    b.settings.graphicMode = true;
    return b;
  }

  it("developer mode on with an override file: the user turn and the head's report-turn rule carry the file's text", () => {
    const b = make(graphicReplyRule(dataDir(OVERRIDE), () => true));
    const words = b.compose(b.newTurn("user", "Compare these", null), false);
    expect(words).toContain(ruleAsNote(OVERRIDE));
    expect(words).not.toContain(GRAPHIC_REPLY_RULE);
    expect(b.headRun.graphicRule()).toBe(ruleAsNote(OVERRIDE));
  });

  it("developer mode off, or no file, or no hook: the constant", () => {
    for (const hook of [graphicReplyRule(dataDir(OVERRIDE), () => false), graphicReplyRule(dataDir(), () => true), undefined]) {
      const b = make(hook);
      const words = b.compose(b.newTurn("user", "Compare these", null), false);
      expect(words).toContain(ruleAsNote(GRAPHIC_REPLY_RULE));
      expect(words).not.toContain(OVERRIDE);
      expect(b.headRun.graphicRule()).toBe(ruleAsNote(GRAPHIC_REPLY_RULE));
    }
  });
});
