// The memory file's size limit at a wake, and how short the recent chat is (2026-12-28).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { memoryOversize, recentChat, RECENT_LINE_LENGTH, RECENT_OLD_REPLY_LENGTH } from "../../src/core/briefing";
import { memoryOversizeNote } from "../../src/core/prompt-arch/notes";
import { MEMORY_LIMIT } from "../../src/core/prompt-arch/words";
import type { ChatRecord } from "../../src/core/store/records";

const dir = mkdtempSync(join(tmpdir(), "context-slim-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, text: string) => { const path = join(dir, name); writeFileSync(path, text); return path; };

describe("memory.md over its limit", () => {
  it("is counted in bytes and in lines; at the limit, missing or not a file it is not over", () => {
    expect(memoryOversize(file("at", "a".repeat(MEMORY_LIMIT.bytes)))).toBeNull();
    expect(memoryOversize(file("lines-at", "x\n".repeat(MEMORY_LIMIT.lines)))).toBeNull();
    expect(memoryOversize(file("bytes", "字".repeat(5_000)))).toEqual({ bytes: 15_000, lines: 1 });
    expect(memoryOversize(file("lines", "x\n".repeat(MEMORY_LIMIT.lines + 1)))).toEqual({ bytes: 302, lines: 151 });
    expect(memoryOversize(join(dir, "none"))).toBeNull();
    mkdirSync(join(dir, "folder"));
    expect(memoryOversize(join(dir, "folder"))).toBeNull();
  });
  it("is told with its size, where to back it up, and that the app leaves it alone", () => {
    const note = memoryOversizeNote("/p/.bot/memory.md", "/p/.bot/artifacts", 68_608, 150);
    expect(note).toContain("/p/.bot/memory.md is 67.0 KB, 150 lines; the limit is 12 KB and at most 150 lines");
    expect(note).toContain("back it up into /p/.bot/artifacts, then compress it");
    expect(note).toContain("The app does not change the file.");
  });
});

describe("the recent chat", () => {
  const long = "w".repeat(RECENT_LINE_LENGTH + 50);
  const row = (id: string, role: ChatRecord["role"], text: string, extra: Partial<ChatRecord> = {}) => ({ id, role, text, date: 0, ...extra }) as ChatRecord;
  const kept = (length: number) => `${"w".repeat(length)}…`;
  const lines = (records: ChatRecord[]) => recentChat(records, { archive: null }).split("\n").filter((line) => line.startsWith("["));

  it("keeps the user's lines, open questions and the latest exchange; older replies are short", () => {
    const out = lines([
      row("1", "user", long),
      row("2", "bot", long),
      row("3", "bot", long, { choices: [{ label: "Yes" }, { label: "No" }] } as Partial<ChatRecord>),
      row("4", "bot", long, { choices: [{ label: "Yes" }], chosen: 0 } as Partial<ChatRecord>),
      row("5", "user", long),
      row("6", "bot", long),
      row("7", "bot", long),
      row("8", "bot", long),
    ]);
    const full = kept(RECENT_LINE_LENGTH), short = kept(RECENT_OLD_REPLY_LENGTH);
    expect(out.map((line) => (line.includes(`: ${full}`) ? "full" : line.includes(`: ${short}`) ? "short" : line))).toEqual(["full", "short", "full", "short", "full", "full", "short", "full"]);
  });
  it("leaves out a bot's render lines, not the user's words about them", () => {
    const text = recentChat([row("1", "user", 'what is <render id="a"/>?'), row("2", "bot", 'Here.\n<render id="abc-1"/>\nDone.'), row("3", "bot", '<render id="only"/>')], { archive: null });
    expect(text).toContain('what is <render id="a"/>?');
    expect(text).toContain("Here.\nDone.");
    expect(text).not.toContain("abc-1");
    expect(text).not.toContain('"only"');
  });
});
