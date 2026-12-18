// app_archive_search (user decision 2026-12-18: "改成單純 grep"): a plain grep over the calling head's own chat archive, for the
// Codex and Antigravity heads (no Grep of their own: Codex's app_read stops at 1 MiB, agy reads by line range). Matching lines
// as "YYYY-MM.md:LINE: text", newest month first and top-down within a month; literal and case-insensitive by default, regex
// optional; capped in lines and line length with a last line saying so; leaves out the user's line being answered; reads only
// the calling bot's own archive (no path parameter, no link followed). A Claude head is not given it: its wake note, prompt and
// refusal point it to Grep on the archive folder.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARCHIVE_LINE_CHARS, ARCHIVE_MAX_LINES, ARCHIVE_SEARCH_TOOL, searchArchive } from "../../src/core/app-tools/archive-search";
import { appTools, workerAppTools } from "../../src/core/app-tools/registry";
import { CLAUDE_APP_TOOLS, CLAUDE_ROUTINE_TOOLS } from "../../src/core/agent/claude-worker-launch";
import { AGY_APP_TOOLS } from "../../src/core/agent/agy-mcp";
import { MANAGED_TOOLS, WORKER_TOOLS } from "../../src/core/agent/codex";
import { COORDINATOR_DENIED } from "../../src/core/agent/coordinator-scope";
import { Bot } from "../../src/core/bot";
import type { BotOptions } from "../../src/core/bot/types";
import type { HeadConfig } from "../../src/core/agent/head";
import { isBotTool } from "../../src/core/bot-tools";
import { recentChat } from "../../src/core/briefing";
import { recentChatNote } from "../../src/core/prompt-arch/notes";
import { ProcessLedger } from "../../src/core/process/ledger";
import { newId, toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { mainProfile, type BotProfile } from "../../src/core/store/workspace";
import { tempDir } from "../helpers";
import { fake } from "../helpers/typed-fakes";

const entry = (stamp: string, who: string, text: string) => `[${stamp}] ${who}: ${text}\n\n`;

/** An archive folder with two months, as briefing.ts `archiveLine` writes them. */
function archive(): string {
  const folder = join(tempDir("archive-search"), "archive");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "2026-11.md"),
    entry("2026-11-20 09:00", "User", "我們先從 ESS-Net 的第一層開始") +
    entry("2026-11-20 09:05", "You (Claude)", "Done: commit a971dd71d has the first layer.") +
    entry("2026-11-28 18:30", "User", "Which machine runs the blog?"));
  writeFileSync(join(folder, "2026-12.md"),
    entry("2026-12-04 10:00", "You (Codex)", "The ess-net plan:\n\n1. encoder\n2. decoder\n\nThat is all.") +
    entry("2026-12-10 11:00", "App notice", "The app restarted.") +
    entry("2026-12-15 08:00", "User", "雕像的那一個 OCR 比對呢？") +
    entry("2026-12-15 08:01", "You (Claude)", "The statue OCR run is on guosw-debian."));
  return folder;
}

describe("app_archive_search: a grep of the archive's lines", () => {
  it("prints matching lines as rg does: file:line: text, newest month first, top-down within a month; literal and case-insensitive", () => {
    const folder = archive();
    expect(searchArchive(folder, { pattern: "ESS-NET" })).toBe(
      "2026-12.md:1: [2026-12-04 10:00] You (Codex): The ess-net plan:\n" +
      "2026-11.md:1: [2026-11-20 09:00] User: 我們先從 ESS-Net 的第一層開始");
    // A line inside a message is a line like any other.
    expect(searchArchive(folder, { pattern: "decoder" })).toBe("2026-12.md:4: 2. decoder");
    expect(searchArchive(folder, { pattern: "OCR" })).toBe(
      "2026-12.md:10: [2026-12-15 08:00] User: 雕像的那一個 OCR 比對呢？\n" +
      "2026-12.md:12: [2026-12-15 08:01] You (Claude): The statue OCR run is on guosw-debian.");
    // Literal: regex characters are plain text unless regex is true; no word splitting.
    expect(searchArchive(folder, { pattern: "a971dd71d" })).toBe("2026-11.md:3: [2026-11-20 09:05] You (Claude): Done: commit a971dd71d has the first layer.");
    expect(searchArchive(folder, { pattern: "blog|statue" })).toBe("No line matches.");
    expect(searchArchive(folder, { pattern: "statue blog" })).toBe("No line matches.");
  });

  it("regex: true reads the pattern as a case-insensitive regular expression; a bad one is refused", () => {
    const folder = archive();
    expect(searchArchive(folder, { pattern: "BLOG|statue", regex: true })).toBe(
      "2026-12.md:12: [2026-12-15 08:01] You (Claude): The statue OCR run is on guosw-debian.\n" +
      "2026-11.md:5: [2026-11-28 18:30] User: Which machine runs the blog?");
    expect(searchArchive(folder, { pattern: "^\\[2026-12-10 ", regex: true })).toBe("2026-12.md:8: [2026-12-10 11:00] App notice: The app restarted.");
    expect(() => searchArchive(folder, { pattern: "(", regex: true })).toThrow(/not a valid regular expression/);
    expect(() => searchArchive(folder, { pattern: "x", regex: "yes" })).toThrow(/regex is true or false/);
  });

  it("caps the lines and their length, and the last line says how many matched", () => {
    const folder = join(tempDir("archive-search-big"), "archive");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "2026-12.md"), Array.from({ length: 120 }, (_, n) => entry("2026-12-01 10:00", "User", `match ${n}`)).join(""));
    const lines = searchArchive(folder, { pattern: "match" }).split("\n");
    expect(lines).toHaveLength(ARCHIVE_MAX_LINES + 1);
    expect(lines[0]).toBe("2026-12.md:1: [2026-12-01 10:00] User: match 0");
    expect(lines.at(-1)).toBe(`[${ARCHIVE_MAX_LINES} of 120 matching lines shown; narrow the pattern to see the rest.]`);
    writeFileSync(join(folder, "2026-11.md"), entry("2026-11-01 10:00", "User", `${"字".repeat(5000)} NEEDLE`));
    const long = searchArchive(folder, { pattern: "needle" });
    expect(long.startsWith(`2026-11.md:1: [2026-11-01 10:00] User: ${"字".repeat(ARCHIVE_LINE_CHARS - 25)}`)).toBe(true);
    expect(long.endsWith(`… [line cut: ${"[2026-11-01 10:00] User: ".length + 5007} characters]`)).toBe(true);
    expect(Array.from(long).length).toBeLessThan(ARCHIVE_LINE_CHARS + 60);
  });

  it("leaves out the message being answered, and only its last copy", () => {
    const folder = archive();
    const current = "[2026-12-15 08:00] User: 雕像的那一個 OCR 比對呢？";
    expect(searchArchive(folder, { pattern: "ocr" }, { exclude: [current] })).toBe("2026-12.md:12: [2026-12-15 08:01] You (Claude): The statue OCR run is on guosw-debian.");
    // A message of several lines is left out whole.
    expect(searchArchive(folder, { pattern: "coder" }, { exclude: ["[2026-12-04 10:00] You (Codex): The ess-net plan:\n\n1. encoder\n2. decoder\n\nThat is all."] })).toBe("No line matches.");
  });

  it("refuses a path or any other parameter it does not know, and a missing or overlong pattern; says when nothing matched", () => {
    const folder = archive();
    expect(() => searchArchive(folder, { pattern: "x", path: "/etc" })).toThrow(/Unknown parameter path/);
    expect(() => searchArchive(folder, { pattern: "x", query: ["y"] })).toThrow(/Unknown parameter query/);
    expect(() => searchArchive(folder, {})).toThrow(/pattern is text/);
    expect(() => searchArchive(folder, { pattern: "" })).toThrow(/pattern is text/);
    expect(() => searchArchive(folder, { pattern: "x".repeat(201) })).toThrow(/pattern is text/);
    expect(searchArchive(folder, { pattern: "nothing like this" })).toBe("No line matches.");
    expect(searchArchive(null, { pattern: "x" })).toBe("Your chat archive is empty.");
  });
});

describe("app_archive_search: only the bot's own archive", () => {
  it("reads only the folder's YYYY-MM.md files: a linked month file, a linked archive folder, other files and subfolders are not read", () => {
    const root = tempDir("archive-search-scope");
    const other = join(root, "other", "archive");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "2026-12.md"), entry("2026-12-01 10:00", "User", "SECRET of the other bot"));
    const own = join(root, "own", "archive");
    mkdirSync(join(own, "2026-10"), { recursive: true });
    writeFileSync(join(own, "2026-11.md"), entry("2026-11-01 10:00", "User", "own words"));
    symlinkSync(join(other, "2026-12.md"), join(own, "2026-12.md"));
    writeFileSync(join(own, "notes-1.md"), entry("2026-12-02 10:00", "User", "SECRET in a stray file"));
    writeFileSync(join(own, "2026-10", "2026-10.md"), entry("2026-10-02 10:00", "User", "SECRET in a subfolder"));
    expect(searchArchive(own, { pattern: "secret|own words", regex: true })).toBe("2026-11.md:1: [2026-11-01 10:00] User: own words");
    // The archive folder itself a link to another bot's: nothing is read.
    const linked = join(root, "linked");
    symlinkSync(other, linked);
    expect(searchArchive(linked, { pattern: "secret" })).toBe("Your chat archive is empty.");
  });

  it("finds lines in an archive inside a gitignored .bot folder (it lists and reads the month files itself, no ignore-aware walker)", () => {
    // A Claude head's Grep (ripgrep) found nothing walking the same folder (2026-12-18; bot-files-grep.test.ts).
    const root = tempDir("archive-search-ignored");
    const folder = join(root, ".bot", "archive");
    mkdirSync(join(root, ".git"), { recursive: true });
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(root, ".bot", ".gitignore"), "*\n");
    writeFileSync(join(folder, "2026-12.md"), entry("2026-12-18 10:00", "User", "改成單純 grep"));
    expect(searchArchive(folder, { pattern: "單純 grep" })).toBe("2026-12.md:1: [2026-12-18 10:00] User: 改成單純 grep");
  });

  function bot(folder: string, storeDir: string, over: Partial<BotProfile>) {
    const profile: BotProfile = { ...mainProfile(storeDir), name: "Project", role: "manager", folder, storeDir, ...over } as BotProfile;
    mkdirSync(storeDir, { recursive: true });
    return new Bot(fake<BotOptions>({
      profile, ledger: new ProcessLedger(join(storeDir, "pids.json")), emit: () => undefined,
      headConfig: () => fake<HeadConfig>({ command: "claude", cwd: folder, sessionId: "s", resume: false, systemPrompt: "" }),
      launch: () => ({ subagentHourCache: false }),
    }));
  }
  const line = (role: ChatRecord["role"], text: string): ChatRecord => ({ id: newId(), role, text, date: toSwiftDate() });
  const search = async (b: Bot, args: Record<string, unknown>) => await b.botTool(ARCHIVE_SEARCH_TOOL, args) as string;

  it("a project bot and its sub bot share a folder, not an archive; the main bot has its own", async () => {
    const dir = tempDir("archive-search-bots");
    const folder = join(dir, "project");
    mkdirSync(folder, { recursive: true });
    const project = bot(folder, join(dir, "store-project"), { id: "11111111-1111-4111-8111-111111111111" });
    const sub = bot(folder, join(dir, "store-sub"), { id: "22222222-2222-4222-8222-222222222222", role: "bot", parent: "11111111-1111-4111-8111-111111111111" });
    const main = bot(join(dir, "main"), join(dir, "main"), { ...mainProfile(dir), folder: join(dir, "main"), storeDir: join(dir, "main") });
    project.add(line("user", "PROJECT-ONLY words"));
    sub.add(line("user", "SUB-ONLY words"));
    main.add(line("user", "MAIN-ONLY words"));
    const words = { pattern: "only words" };
    expect((await search(project, words)).split("\n")).toEqual([expect.stringMatching(/PROJECT-ONLY/)]);
    expect((await search(sub, words)).split("\n")).toEqual([expect.stringMatching(/SUB-ONLY/)]);
    expect((await search(main, words)).split("\n")).toEqual([expect.stringMatching(/MAIN-ONLY/)]);
    // No parameter reaches another archive.
    await expect(project.botTool(ARCHIVE_SEARCH_TOOL, { pattern: "SUB-ONLY", path: join(folder, ".bot", "sub-bots") })).rejects.toThrow(/Unknown parameter path/);
  });

  it("leaves out the user's line the head's turn answers (it was archived when it came in), and only that one", async () => {
    const dir = tempDir("archive-search-turn");
    const folder = join(dir, "project");
    mkdirSync(folder, { recursive: true });
    const b = bot(folder, join(dir, "store"), { id: "33333333-3333-4333-8333-333333333333" });
    const older = line("user", "the statue OCR, first try");
    const now = line("user", "and the statue OCR now?");
    b.add(older);
    b.add(line("bot", "The statue OCR is done."));
    b.add(now);
    expect((await search(b, { pattern: "statue" })).split("\n")).toHaveLength(3);
    Object.defineProperty(b, "turn", { get: () => ({ userId: now.id }), configurable: true });
    const answering = (await search(b, { pattern: "statue" })).split("\n");
    expect(answering).toHaveLength(2);
    expect(answering.join("\n")).not.toContain("now?");
    expect(answering[0]).toContain("first try");
    expect(answering[1]).toMatch(/The statue OCR is done\.$/);
  });

  it("is a head's tool: a worker's call is refused (a worker reads the files itself)", async () => {
    const dir = tempDir("archive-search-worker");
    mkdirSync(join(dir, "project"), { recursive: true });
    const b = bot(join(dir, "project"), join(dir, "store"), { id: "44444444-4444-4444-8444-444444444444" });
    await expect(b.botTool(ARCHIVE_SEARCH_TOOL, { pattern: "x" }, "worker")).rejects.toThrow(/Workers read the chat archive/);
  });
});

describe("app_archive_search reaches the Codex and Antigravity heads; a Claude head Greps", () => {
  it("the Codex and Antigravity coordinators list it (pattern and regex, no path); no Claude head and no worker does", () => {
    for (const tools of [AGY_APP_TOOLS, MANAGED_TOOLS, appTools("codex"), appTools("agy")]) {
      const tool = tools.find((candidate) => candidate.name === ARCHIVE_SEARCH_TOOL) as { inputSchema: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } } | undefined;
      expect(tool).toBeDefined();
      expect(Object.keys(tool!.inputSchema.properties)).toEqual(["pattern", "regex"]);
      expect(tool!.inputSchema.required).toEqual(["pattern"]);
      expect(tool!.inputSchema.additionalProperties).toBe(false);
    }
    for (const tools of [CLAUDE_APP_TOOLS, CLAUDE_ROUTINE_TOOLS, appTools("claude")]) expect(tools.map((tool) => tool.name)).not.toContain(ARCHIVE_SEARCH_TOOL);
    for (const engine of ["claude", "codex", "agy"] as const) expect(workerAppTools(engine).map((tool) => tool.name)).not.toContain(ARCHIVE_SEARCH_TOOL);
    expect(WORKER_TOOLS.map((tool) => tool.name)).not.toContain(ARCHIVE_SEARCH_TOOL);
    expect(isBotTool(ARCHIVE_SEARCH_TOOL)).toBe(true);
  });

  it("the wake note names the tool for Codex and Antigravity, and Grep on the month files for Claude", () => {
    const wake = recentChatNote("/p/.bot/archive", "[12/15, 08:00] User: hi");
    expect(wake).toContain("app_archive_search");
    expect(wake).toContain("/p/.bot/archive");
    expect(wake).not.toContain("Grep");
    expect(wake).toContain("You were asleep since");
    const claude = recentChatNote("/p/.bot/archive", "[12/15, 08:00] User: hi", true);
    expect(claude).toContain("Grep your chat archive's month files (/p/.bot/archive/YYYY-MM.md)");
    expect(claude).not.toContain("app_archive_search");
  });

  it("recentChat: grep picks the Claude note; a tail cut keeps the note's own words", () => {
    const records: ChatRecord[] = Array.from({ length: 20 }, (_, n) => ({ id: `r${n}`, role: "user", text: `${n} ${"words ".repeat(100)}`, date: toSwiftDate(Date.UTC(2026, 11, 15, 8, n)) }));
    for (const head of ["claude", "codex", "agy", null] as const) {
      expect(recentChat(records, { archive: "/p/archive", head })).toContain("app_archive_search");
      expect(recentChat(records, { archive: "/p/archive", head, grep: true })).toContain("Grep your chat archive");
    }
    const cut = recentChat(records, { archive: "/p/archive", tail: 6_000 });
    expect(cut.startsWith("(App: The last messages in this chat")).toBe(true);
    expect(cut).toContain("app_archive_search");
    expect(cut.length).toBeLessThan(6_400);
  });

  it("a Claude coordinator's refusal says the archive needs no worker: Grep its month files", () => {
    const text = COORDINATOR_DENIED("/p/.bot");
    expect(text).not.toContain("app_archive_search");
    expect(text).toContain("Grep and Read its month files");
    expect(text).toContain("app_handoff");
  });
});
