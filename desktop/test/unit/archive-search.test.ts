// app_archive_search (2026-12-18): every head searches its own chat archive on every engine (research
// .bot/artifacts/archive-lookup/report.md: Codex's app_read stops at 1 MiB, Antigravity reads by line range). The tool finds
// whole messages by any of several phrasings, by date and by speaker; caps what it returns and says what it left out; leaves
// out the user's line being answered; and reads only the calling bot's own archive (no path parameter, no link followed).
// The wake note, the note of a new session at the context cap, the head prompt and a Claude head's refusal point to it.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARCHIVE_OUTPUT_BYTES, ARCHIVE_QUERY_TOKENS, ARCHIVE_SEARCH_TOOL, searchArchive } from "../../src/core/app-tools/archive-search";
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

type Result = ReturnType<typeof searchArchive>;
const entry = (stamp: string, who: string, text: string) => `[${stamp}] ${who}: ${text}\n\n`;
/** The "[date time]" of each message a result shows, in its order. */
const stamps = (result: Result) => [...result.messages.matchAll(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\] /gm)].map((match) => match[1]);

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

describe("app_archive_search: finding messages", () => {
  it("finds whole messages by any of several phrasings, case-insensitive, best match first", () => {
    const result = searchArchive(archive(), { query: ["ESS-NET", "雕像"] });
    expect(result.order).toBe("best match first (ties: newest first)");
    expect(result.matches).toBe(3);
    // "ess-net" counts as itself and as "ess" and "net", so its two messages outrank the one with 雕像; they tie, newest first.
    expect(stamps(result)).toEqual(["2026-12-04 10:00", "2026-11-20 09:00", "2026-12-15 08:00"]);
    // A message with blank lines inside is one message, whole.
    expect(result.messages).toContain("[2026-12-04 10:00] You (Codex): The ess-net plan:\n\n1. encoder\n2. decoder\n\nThat is all.");
    expect(result.messages).not.toContain("statue");
    expect(result.cut).toBeUndefined();
    // An id or a commit sha is a word like any other.
    expect(searchArchive(archive(), { query: ["a971dd71d"] }).messages).toBe("[2026-11-20 09:05] You (Claude): Done: commit a971dd71d has the first layer.");
    // One phrasing may come as plain text.
    expect(searchArchive(archive(), { query: "blog" }).matches).toBe(1);
  });

  it("since, until and who narrow it (who is the start of the speaker, case-insensitive)", () => {
    const folder = archive();
    const sorted = (result: Result) => stamps(result).sort();
    expect(sorted(searchArchive(folder, { query: ["ess-net", "ocr", "machine"], since: "2026-12-01" }))).toEqual(["2026-12-04 10:00", "2026-12-15 08:00", "2026-12-15 08:01"]);
    expect(sorted(searchArchive(folder, { query: ["ess-net", "ocr", "machine"], until: "2026-11-28" }))).toEqual(["2026-11-20 09:00", "2026-11-28 18:30"]);
    expect(stamps(searchArchive(folder, { query: ["ocr"], since: "2026-12-15 08:01", until: "2026-12-15 08:01" }))).toEqual(["2026-12-15 08:01"]);
    expect(sorted(searchArchive(folder, { query: ["ocr", "ess", "machine"], who: "user" }))).toEqual(["2026-11-20 09:00", "2026-11-28 18:30", "2026-12-15 08:00"]);
    expect(sorted(searchArchive(folder, { query: ["the"], who: "You" }))).toEqual(["2026-11-20 09:05", "2026-12-04 10:00", "2026-12-15 08:01"]);
    expect(() => searchArchive(folder, { query: ["x"], since: "last week" })).toThrow(/YYYY-MM-DD/);
  });

  it("recent: N gives the last N messages, oldest first, across months; who still applies", () => {
    const folder = archive();
    const recent = searchArchive(folder, { recent: 5 });
    expect(recent.order).toBe("oldest first");
    expect(recent.shown).toBe(5);
    expect(recent.messages.startsWith("[2026-11-28 18:30] User: Which machine")).toBe(true);
    expect(recent.messages.endsWith("[2026-12-15 08:01] You (Claude): The statue OCR run is on guosw-debian.")).toBe(true);
    const users = searchArchive(folder, { recent: 2, who: "user" });
    expect(users.messages).toBe("[2026-11-28 18:30] User: Which machine runs the blog?\n\n[2026-12-15 08:00] User: 雕像的那一個 OCR 比對呢？");
  });

  it("caps what it returns and says what was left out: past the limit, past the size cap, a message too long", () => {
    const folder = join(tempDir("archive-search-big"), "archive");
    mkdirSync(folder, { recursive: true });
    const many = Array.from({ length: 120 }, (_, n) => entry(`2026-12-01 ${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`, "User", `match ${n} ${"字".repeat(900)}`)).join("");
    writeFileSync(join(folder, "2026-12.md"), many);
    const big = searchArchive(folder, { query: ["match"], limit: 50 });
    expect(big.matches).toBe(120);
    expect(big.shown).toBeGreaterThan(0);
    expect(big.shown).toBeLessThan(50);
    expect(Buffer.byteLength(JSON.stringify(big.messages))).toBeLessThanOrEqual(ARCHIVE_OUTPUT_BYTES);
    expect(big.cut).toMatch(/lower-ranked messages? left out at the size cap/);
    expect(big.cut).toMatch(/70 lower-ranked matches past limit 50/);
    // Equal scores: newest first.
    expect(big.messages.startsWith("[2026-12-01 01:59] User: match 119")).toBe(true);
    const few = searchArchive(folder, { query: ["match"], limit: 2 });
    expect(few.shown).toBe(2);
    expect(few.cut).toMatch(/118 lower-ranked matches past limit 2/);
    // recent keeps the newest when the size cap cuts.
    const recent = searchArchive(folder, { recent: 50 });
    expect(recent.messages.endsWith(`match 119 ${"字".repeat(900)}`)).toBe(true);
    expect(recent.cut).toMatch(/older messages? left out at the size cap/);

    const text = `${"a".repeat(8000)} NEEDLE ${"b".repeat(8000)}`;
    writeFileSync(join(folder, "2026-11.md"), entry("2026-11-01 10:00", "User", text));
    const long = searchArchive(folder, { query: ["needle"] });
    expect(long.messages).toContain("NEEDLE");
    expect(long.messages.startsWith("[2026-11-01 10:00] User: … ")).toBe(true);
    expect(long.messages.endsWith(` … [shown in part: ${"[2026-11-01 10:00] User: ".length + text.length} characters in all]`)).toBe(true);
    expect(long.messages.length).toBeLessThan(3200);
  });

  it("leaves out the message being answered", () => {
    const folder = archive();
    const current = "[2026-12-15 08:00] User: 雕像的那一個 OCR 比對呢？";
    const result = searchArchive(folder, { query: ["ocr"] }, { exclude: [current] });
    expect(result.messages).toBe("[2026-12-15 08:01] You (Claude): The statue OCR run is on guosw-debian.");
    expect(searchArchive(folder, { recent: 1 }, { exclude: ["[2026-12-15 08:01] You (Claude): The statue OCR run is on guosw-debian."] }).messages).toBe(current);
  });

  it("a phrasing of several words finds a message with them apart, in any order (feedback: \"OFTTA 候選 資料集\" found nothing)", () => {
    const folder = join(tempDir("archive-search"), "archive");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "2026-12.md"),
      entry("2026-12-18 03:20", "User", "幫我找跨領域的資料集") +
      entry("2026-12-18 03:27", "You (Antigravity)", "查核完成：只找到 1 套——OFTTA（穿戴式 HAR），旗下 3 個資料集都有逐折權重。\n\n其餘候選都缺權重。") +
      entry("2026-12-18 03:29", "You (Antigravity)", "OFTTA 是 online TTA。"));
    // Sent as one string, as an Antigravity head did: the words are far apart and in another order in the message.
    const result = searchArchive(folder, { query: "OFTTA 候選 資料集" });
    expect(result.matches).toBe(3);
    expect(stamps(result)[0]).toBe("2026-12-18 03:27");
    expect(stamps(searchArchive(folder, { query: ["資料集  oftta"] }))).toContain("2026-12-18 03:27");
    // Each word's own count is always given; a word no message has is 0.
    const partly = searchArchive(folder, { query: ["OFTTA 候選 tent"] });
    expect(stamps(partly)[0]).toBe("2026-12-18 03:27");
    expect(partly.words).toEqual({ oftta: 2, 候選: 1, tent: 0 });
  });

  it("ranks by how rare the matched words are: the one message with the rare words comes first among many with common ones", () => {
    const folder = join(tempDir("archive-search-rank"), "archive");
    mkdirSync(folder, { recursive: true });
    const common = Array.from({ length: 60 }, (_, n) => entry(`2026-12-${String(1 + (n % 28)).padStart(2, "0")} 1${n % 10}:${String(n).padStart(2, "0")}`,
      "You (Claude)", `資料集 ${n}：這個資料集的候選清單還在整理，dataset list ${n}.`)).join("");
    writeFileSync(join(folder, "2026-11.md"), entry("2026-11-03 09:00", "You (Antigravity)", "查核完成：OFTTA（穿戴式 HAR）旗下 3 個資料集都有逐折權重，是唯一的候選。"));
    writeFileSync(join(folder, "2026-12.md"), common);
    const result = searchArchive(folder, { query: ["OFTTA 候選 資料集"] });
    expect(result.matches).toBe(61);
    expect(stamps(result)[0]).toBe("2026-11-03 09:00");
    expect(result.cut).toMatch(/51 lower-ranked matches past limit 10/);
    expect(result.words).toEqual({ oftta: 1, 候選: 61, 資料集: 61 });
    expect(result.note).toBeUndefined();
    // Latin and Chinese run together split into the Latin word and the Chinese pairs (review fdab8144).
    const joined = searchArchive(folder, { query: ["OFTTA候選資料集"] });
    expect(stamps(joined)[0]).toBe("2026-11-03 09:00");
    expect(joined.words).toEqual({ oftta候選資料集: 61 });
  });

  it("Latin inside Chinese is its own word, and full-width letters match plain ones (NFKC)", () => {
    const folder = join(tempDir("archive-search-mixed"), "archive");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "2026-12.md"),
      entry("2026-12-01 10:00", "User", "EEG 的資料先放著") +
      entry("2026-12-02 10:00", "User", "今天天氣很好") +
      entry("2026-12-03 10:00", "User", "ＥＥＧ 全形"));
    // "用EEG訊號做分類": "eeg" is a word of its own, so the messages with only EEG are found.
    expect(stamps(searchArchive(folder, { query: ["用EEG訊號做分類"] })).sort()).toEqual(["2026-12-01 10:00", "2026-12-03 10:00"]);
    expect(stamps(searchArchive(folder, { query: ["ＥＥＧ"] })).sort()).toEqual(["2026-12-01 10:00", "2026-12-03 10:00"]);
    expect(searchArchive(folder, { query: ["eeg"] }).words).toEqual({ eeg: 2 });
  });

  it("a query of very many words is searched for its first ARCHIVE_QUERY_TOKENS tokens, and note says how many were left out", () => {
    const folder = join(tempDir("archive-search-cap"), "archive");
    mkdirSync(folder, { recursive: true });
    const words = Array.from({ length: ARCHIVE_QUERY_TOKENS + 6 }, (_, n) => `w${n}x`);
    writeFileSync(join(folder, "2026-12.md"), entry("2026-12-01 10:00", "User", "w0x here") + entry("2026-12-02 10:00", "User", `${words.at(-1)} here`));
    const result = searchArchive(folder, { query: [words.slice(0, 35).join(" "), words.slice(35).join(" ")] });
    expect(stamps(result)).toEqual(["2026-12-01 10:00"]);
    expect(result.note).toContain(`only its first ${ARCHIVE_QUERY_TOKENS} were searched, 6 more were not`);
  });

  it("Chinese without spaces matches by its character pairs: \"候選資料集\" finds the message that says 候選 and 資料集 apart", () => {
    const folder = join(tempDir("archive-search-cjk"), "archive");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "2026-12.md"),
      entry("2026-12-01 10:00", "User", "今天天氣很好") +
      entry("2026-12-02 10:00", "You (Claude)", "查核完成：旗下 3 個資料集都有權重，其餘候選都缺。") +
      entry("2026-12-03 10:00", "User", "Sleep-EDF 的結果呢？"));
    const result = searchArchive(folder, { query: ["候選資料集"] });
    expect(stamps(result)).toEqual(["2026-12-02 10:00"]);
    // The word counts the messages its pairs matched, as the ranking did.
    expect(result.words).toEqual({ 候選資料集: 1 });
    // A hyphenated name also matches by its parts.
    expect(stamps(searchArchive(folder, { query: ["sleep edf"] }))).toEqual(["2026-12-03 10:00"]);
    expect(stamps(searchArchive(folder, { query: ["Sleep-EDF"] }))).toEqual(["2026-12-03 10:00"]);
  });

  it("a long message is shown around its rarest matched word, not a common one", () => {
    const folder = join(tempDir("archive-search-clip"), "archive");
    mkdirSync(folder, { recursive: true });
    const text = `the ${"a ".repeat(4000)} RAREWORD ${"b ".repeat(4000)}`;
    writeFileSync(join(folder, "2026-12.md"), entry("2026-12-01 10:00", "User", text) + entry("2026-12-02 10:00", "User", "the other one"));
    const result = searchArchive(folder, { query: ["the rareword"] });
    expect(stamps(result)[0]).toBe("2026-12-01 10:00");
    expect(result.messages).toContain("RAREWORD");
  });

  it("refuses a path or any other parameter it does not know, and query with recent; says when nothing matched", () => {
    const folder = archive();
    expect(() => searchArchive(folder, { query: ["x"], path: "/etc" })).toThrow(/Unknown parameter path/);
    expect(() => searchArchive(folder, { query: ["x"], folder: "../other" })).toThrow(/Unknown parameter folder/);
    expect(() => searchArchive(folder, { query: ["x"], recent: 3 })).toThrow(/not both/);
    expect(() => searchArchive(folder, {})).toThrow(/query .* or recent/);
    expect(() => searchArchive(folder, { recent: 0 })).toThrow(/1 to 50/);
    expect(() => searchArchive(folder, { query: [1] })).toThrow(/query/);
    expect(searchArchive(folder, { query: ["nothing like this"] })).toMatchObject({ matches: 0, shown: 0, messages: "", note: expect.stringContaining("Nothing matched"),
      words: { nothing: 0, like: 0, this: 0 } });
    expect(searchArchive(null, { recent: 3 })).toMatchObject({ shown: 0, note: expect.stringContaining("empty") });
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
    expect(searchArchive(own, { query: ["secret", "own words"] }).messages).toBe("[2026-11-01 10:00] User: own words");
    expect(searchArchive(own, { recent: 50 }).messages).toBe("[2026-11-01 10:00] User: own words");
    // The archive folder itself a link to another bot's: nothing is read.
    const linked = join(root, "linked");
    symlinkSync(other, linked);
    expect(searchArchive(linked, { query: ["secret"] })).toMatchObject({ shown: 0, messages: "" });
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
  const search = async (b: Bot, args: Record<string, unknown>) => await b.botTool(ARCHIVE_SEARCH_TOOL, args) as Result;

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
    const words = { query: ["only words"] };
    expect((await search(project, words)).messages).toMatch(/PROJECT-ONLY/);
    expect((await search(project, words)).matches).toBe(1);
    expect((await search(sub, words)).messages).toMatch(/SUB-ONLY/);
    expect((await search(sub, words)).matches).toBe(1);
    expect((await search(main, words)).messages).toMatch(/MAIN-ONLY/);
    expect((await search(main, words)).matches).toBe(1);
    // No parameter reaches another archive.
    await expect(project.botTool(ARCHIVE_SEARCH_TOOL, { query: ["SUB-ONLY"], path: join(folder, ".bot", "sub-bots") })).rejects.toThrow(/Unknown parameter path/);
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
    expect((await search(b, { query: ["statue"] })).matches).toBe(3);
    Object.defineProperty(b, "turn", { get: () => ({ userId: now.id }), configurable: true });
    const answering = await search(b, { query: ["statue"] });
    expect(answering.matches).toBe(2);
    expect(answering.messages).not.toContain("now?");
    expect(answering.messages).toContain("first try");
    expect((await search(b, { recent: 1 })).messages).toMatch(/The statue OCR is done\.$/);
  });

  it("is a head's tool: a worker's call is refused (a worker reads the files itself)", async () => {
    const dir = tempDir("archive-search-worker");
    mkdirSync(join(dir, "project"), { recursive: true });
    const b = bot(join(dir, "project"), join(dir, "store"), { id: "44444444-4444-4444-8444-444444444444" });
    await expect(b.botTool(ARCHIVE_SEARCH_TOOL, { recent: 1 }, "worker")).rejects.toThrow(/Workers read the chat archive/);
  });
});

describe("app_archive_search reaches every head, and what points to it", () => {
  it("every coordinator's inventory lists it, with no path parameter; no worker's does", () => {
    for (const tools of [CLAUDE_APP_TOOLS, CLAUDE_ROUTINE_TOOLS, AGY_APP_TOOLS, MANAGED_TOOLS, ...(["claude", "codex", "agy"] as const).map((engine) => appTools(engine))]) {
      const tool = tools.find((candidate) => candidate.name === ARCHIVE_SEARCH_TOOL) as { inputSchema: { properties: Record<string, unknown>; additionalProperties: boolean } } | undefined;
      expect(tool).toBeDefined();
      expect(Object.keys(tool!.inputSchema.properties)).toEqual(["query", "since", "until", "who", "limit", "recent"]);
      expect(tool!.inputSchema.additionalProperties).toBe(false);
    }
    for (const engine of ["claude", "codex", "agy"] as const) expect(workerAppTools(engine).map((tool) => tool.name)).not.toContain(ARCHIVE_SEARCH_TOOL);
    expect(WORKER_TOOLS.map((tool) => tool.name)).not.toContain(ARCHIVE_SEARCH_TOOL);
    expect(isBotTool(ARCHIVE_SEARCH_TOOL)).toBe(true);
  });

  it("the wake note names the tool, not Grep; a new session at the context cap says so", () => {
    const wake = recentChatNote("/p/.bot/archive", "[12/15, 08:00] User: hi");
    expect(wake).toContain("app_archive_search");
    expect(wake).toContain("/p/.bot/archive");
    expect(wake).not.toContain("Grep");
    expect(wake).toContain("You were asleep since");
    const fresh = recentChatNote("/p/.bot/archive", "[12/15, 08:00] User: hi", true);
    expect(fresh).toContain("app_archive_search");
    expect(fresh).toContain("This is a new session");
    expect(fresh).toContain("earlier conversation is only in your chat archive");
    expect(fresh).not.toContain("asleep");
  });

  it("recentChat: the same note for every engine's head; a tail cut keeps the note's own words", () => {
    const records: ChatRecord[] = Array.from({ length: 20 }, (_, n) => ({ id: `r${n}`, role: "user", text: `${n} ${"words ".repeat(100)}`, date: toSwiftDate(Date.UTC(2026, 11, 15, 8, n)) }));
    for (const head of ["claude", "codex", "agy", null] as const) {
      expect(recentChat(records, { archive: "/p/archive", head })).toContain("app_archive_search");
      expect(recentChat(records, { archive: "/p/archive", head, fresh: true })).toContain("This is a new session");
    }
    const cut = recentChat(records, { archive: "/p/archive", tail: 6_000 });
    expect(cut.startsWith("(App: The last messages in this chat")).toBe(true);
    expect(cut).toContain("app_archive_search");
    expect(cut.length).toBeLessThan(6_400);
  });

  it("a Claude coordinator's refusal says the archive needs no worker", () => {
    const text = COORDINATOR_DENIED("/p/.bot");
    expect(text).toContain("app_archive_search");
    expect(text).toContain("Grep its archive folder");
    expect(text).toContain("app_handoff");
  });
});
