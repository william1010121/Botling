// The memory file's size limit at a wake, and how short the recent chat is (2026-12-28).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readMemory, recentChat, RECENT_LINE_LENGTH, RECENT_OLD_REPLY_LENGTH } from "../../src/core/briefing";
import { savedMemoryNote } from "../../src/core/prompt-arch/notes";
import { MEMORY_LIMIT } from "../../src/core/prompt-arch/words";
import type { ChatRecord } from "../../src/core/store/records";

const dir = mkdtempSync(join(tmpdir(), "context-slim-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, text: string) => { const path = join(dir, name); writeFileSync(path, text); return path; };

describe("memory.md in a wake note", () => {
  it("is given whole up to the limit, counted in characters, and said to be none when there is no file", () => {
    const whole = "字".repeat(MEMORY_LIMIT - 1) + "𠮷";
    const note = savedMemoryNote("/p/.bot/memory.md", readMemory(file("at", whole)));
    expect(note.endsWith(`\n${whole}`)).toBe(true);
    expect(note).not.toContain("CUT");
    expect(savedMemoryNote("/p/.bot/memory.md", readMemory(join(dir, "none")))).toContain("(No saved memory.)");
    mkdirSync(join(dir, "folder"));
    expect(readMemory(join(dir, "folder"))).toBe("");
  });
  it("past the limit says it was cut, how long the file is and where details go, and leaves the file alone", () => {
    const long = "a".repeat(MEMORY_LIMIT) + "TAIL";
    const path = file("long", long);
    const note = savedMemoryNote("/p/.bot/memory.md", readMemory(path));
    expect(note).toContain("CUT: the file is 8,004 characters and only the first 8,000 characters follow");
    expect(note).toContain("topic files in /p/.bot/memory/");
    expect(note).not.toContain("TAIL");
    expect(note.endsWith("a".repeat(MEMORY_LIMIT))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(long);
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
