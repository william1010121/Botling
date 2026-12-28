// The memory file's size limit at a wake, and how short the recent chat is (2026-12-28).
import { execFileSync, spawn } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readMemory, recentChat, RECENT_FULL_LINES, RECENT_LINE_LENGTH, RECENT_OLD_REPLY_LENGTH } from "../../src/core/briefing";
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
  it("answers at once for a FIFO in its place instead of waiting for a writer", () => {
    const fifo = join(dir, "fifo"), released = join(dir, "released");
    execFileSync("mkfifo", [fifo]);
    // A read that waited would only be let go by this writer, which says first that it came.
    const writer = spawn("sh", ["-c", 'sleep 5; : > "$2"; : > "$1"', "sh", fifo, released], { detached: true, stdio: "ignore" });
    try {
      expect(readMemory(fifo)).toBe("");
      expect(existsSync(released)).toBe(false);
    } finally { process.kill(-writer.pid!, "SIGKILL"); }
    // Bytes waiting in it (held open by a reader, the writer gone) are not the memory either.
    const held = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const gone = openSync(fifo, constants.O_WRONLY);
      writeSync(gone, "not memory");
      closeSync(gone);
      expect(readMemory(fifo)).toBe("");
    } finally { closeSync(held); }
  });
  it("past the limit says it was cut, how long the file is and where details go, and leaves the file alone", () => {
    const long = "a".repeat(MEMORY_LIMIT) + "TAIL";
    const path = file("long", long);
    const note = savedMemoryNote("/p/.bot/memory.md", readMemory(path));
    expect(note).toContain("CUT: the file is 8,004 characters and only the first 8,000 characters follow");
    expect(note).toContain("Answer the current message first. Then have a worker (app_handoff)");
    expect(note).toContain("Without app workers, do this yourself after answering.");
    expect(note).toContain("under a new dated name (never over an earlier backup), re-read the file");
    expect(note).toContain("add to a topic file, never replace what it holds");
    expect(note).toContain("topic files in /p/.bot/memory/");
    expect(note).not.toContain("TAIL");
    expect(note.endsWith("a".repeat(MEMORY_LIMIT))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(long);
  });
  it("past the limit names the headings it does not show and the one it cuts", () => {
    const head = "## Current status\nok\n## In progress\n";
    const inside = savedMemoryNote("/p/memory.md", `${head}${"a".repeat(MEMORY_LIMIT)}\n## Waiting on you\n## Decided\n`);
    expect(inside).toContain('Not in the part shown: "Waiting on you", "Decided". "In progress" is cut partway.');
    // Cut exactly between two sections: nothing is partway.
    const between = `${head}${"a".repeat(MEMORY_LIMIT - head.length)}\n## Waiting on you\n## Decided\n`;
    const note = savedMemoryNote("/p/memory.md", between);
    expect(note).toContain('Not in the part shown: "Waiting on you", "Decided".');
    expect(note).not.toContain("cut partway");
  });
});

describe("the recent chat", () => {
  const long = "w".repeat(RECENT_LINE_LENGTH + 50);
  const row = (id: string, role: ChatRecord["role"], text: string, extra: Partial<ChatRecord> = {}) => ({ id, role, text, date: 0, ...extra }) as ChatRecord;
  const kept = (length: number) => `${"w".repeat(length)}…`;
  const lines = (records: ChatRecord[]) => recentChat(records, { archive: null }).split("\n").filter((line) => line.startsWith("["));

  const full = kept(RECENT_LINE_LENGTH), short = kept(RECENT_OLD_REPLY_LENGTH);
  const lengths = (records: ChatRecord[]) => lines(records).map((line) => (line.includes(`: ${full}`) ? "full" : line.includes(`: ${short}`) ? "short" : line));
  const bots = (count: number) => Array.from({ length: count }, (_, i) => row(`b${i}`, "bot", long));

  it("keeps the last 8 lines at full length, whoever wrote them; older bot replies are short", () => {
    expect(RECENT_FULL_LINES).toBe(8);
    expect(lengths(bots(11))).toEqual([...Array(3).fill("short"), ...Array(8).fill("full")]);
    // A line that says nothing (a chart alone) takes none of the eight places.
    expect(lengths([...bots(9), row("r", "bot", '<render id="x"/>')])).toEqual(["short", ...Array(8).fill("full")]);
  });
  it("further back still keeps the user's lines, open questions and the latest exchange", () => {
    const out = lengths([
      row("1", "user", long),
      row("2", "bot", long),
      row("3", "bot", long, { choices: [{ label: "Yes" }, { label: "No" }] } as Partial<ChatRecord>),
      row("4", "bot", long, { choices: [{ label: "Yes" }], chosen: 0 } as Partial<ChatRecord>),
      row("5", "user", long),
      row("6", "bot", long),
      ...bots(9),
    ]);
    // 2 and 4 are old and answered; 3 is open; 6 is the reply to the user's last line.
    expect(out.slice(0, 7)).toEqual(["full", "short", "full", "short", "full", "full", "short"]);
    expect(out.slice(7)).toEqual(Array(8).fill("full"));
  });
  it("leaves out a bot's render lines, not the user's words about them", () => {
    const text = recentChat([row("1", "user", 'what is <render id="a"/>?'), row("2", "bot", 'Here.\n<render id="abc-1"/>\nDone.'), row("3", "bot", '<render id="only"/>')], { archive: null });
    expect(text).toContain('what is <render id="a"/>?');
    expect(text).toContain("Here.\nDone.");
    expect(text).not.toContain("abc-1");
    expect(text).not.toContain('"only"');
  });
});
