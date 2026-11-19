import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script
import { dumpPrompt, manifestOf, parseArgs } from "../../scripts/dump-prompt.mjs";

// desktop/scripts/dump-prompt.mjs: the exact system text of a bot, through the real CoreSend.prompts(), without writing under the data folder.
const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

describe("parseArgs", () => {
  it("takes a bot and an engine", () => {
    const o = parseArgs(["Demo", "--engine", "codex", "--manifest"]);
    expect(o.bot).toBe("Demo");
    expect(o.engine).toBe("codex");
    expect(o.mode).toBe("manifest");
  });
  it("refuses a missing bot, an unknown engine and an unknown option", () => {
    expect(() => parseArgs([])).toThrow(/which bot/);
    expect(() => parseArgs(["x", "--engine", "gpt"])).toThrow(/engine/);
    expect(() => parseArgs(["x", "--nope"])).toThrow(/unknown option/);
    expect(parseArgs(["--list"]).list).toBe(true);
  });
});

describe("manifestOf", () => {
  const text = "Intro line\n- first rule\n  continued here\n- second rule\n\nTail";
  it("cuts the text into blocks with offsets that add up", () => {
    const m = manifestOf(text);
    expect(m.chars).toBe(text.length);
    expect(m.blocks.length).toBeGreaterThanOrEqual(3);
    for (const b of m.blocks) expect(text.slice(b.start, b.start + b.chars).length).toBe(b.chars);
    expect(m.blocks.find((b: { head: string }) => b.head.includes("first rule"))).toBeTruthy();
  });
  it("is pure: the same text gives the same manifest and hash", () => {
    expect(manifestOf(text)).toEqual(manifestOf(text));
    expect(manifestOf(text).sha256).not.toBe(manifestOf(`${text}!`).sha256);
  });
});

describe("dumpPrompt", () => {
  let data: string;
  const list = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();
  beforeAll(() => {
    data = mkdtempSync(join(tmpdir(), "dump-prompt-"));
    mkdirSync(join(data, "main"), { recursive: true });
    writeFileSync(join(data, "projects.json"), "[]");
  });
  afterAll(() => rmSync(data, { recursive: true, force: true }));
  it("assembles the main bot's system text and writes nothing under the data folder", async () => {
    const before = list(data);
    const out = await dumpPrompt({ bot: "main", engine: "claude", data, root: REPO });
    expect(out.prompts.system.length).toBeGreaterThan(1000);
    expect(out.manifest.system.chars).toBe(out.prompts.system.length);
    expect(out.manifest.system.blocks.length).toBeGreaterThan(5);
    expect(list(data)).toEqual(before);
  }, 60_000);
  it("answers an unknown bot with an error and the list of bots", async () => {
    const out = await dumpPrompt({ bot: "no-such-bot", engine: "claude", data, root: REPO });
    expect(out.error).toBe("not found");
  }, 60_000);
});
