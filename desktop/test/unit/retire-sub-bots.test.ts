// Sub bots were removed on 2026-12-18. At start their projects.json rows are marked `retired` (never deleted) and each one's
// chat, notes, progress and routines are copied once to <project>/.bot/artifacts/retired-sub-bots/<name>/ with an INDEX.md
// (retired-sub-bots.ts). A tab's chat, a /discuss room and a plugin's chat are left alone. A second run writes nothing, a file
// already there is never written over, and a link in the way is refused.
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Core } from "../../src/core/server";
import { saveProjectRow, updateProjectRow } from "../../src/core/projects";
import { RETIRED_EXPORT_DIR, RETIRED_ON, retireSubBots, type ChatReader } from "../../src/core/retired-sub-bots";
import { Layout } from "../../src/core/store/workspace";
import { toSwiftDate, type ChatRecord } from "../../src/core/store/records";
import { FileBotStore } from "../../src/core/store/bot-store";
import { tempDir } from "../helpers";

const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const SUB = "A1B2C3D4-0000-4000-8000-000000000001";
const ROOM = "A1B2C3D4-0000-4000-8000-000000000002";
const PLUGIN_CHAT = "A1B2C3D4-0000-4000-8000-000000000003";
const TAB_CHAT = "A1B2C3D4-0000-4000-8000-000000000004";
const TWIN = "B2C3D4E5-0000-4000-8000-000000000005";

const line = (id: string, role: ChatRecord["role"], text: string): ChatRecord => ({ id, role, text, date: toSwiftDate(Date.UTC(2026, 10, 1, 9, 0)) });
const chats: Record<string, ChatRecord[]> = {
  [SUB]: [line("1", "user", "Make the settings page"), line("2", "notice", "Made it."), line("3", "bot", "Done: the page is in.")],
};
const readChat: ChatReader = (id) => chats[id] ?? [];

function fixture() {
  const dir = tempDir("retire-sub-bots");
  const folder = tempDir("retire-sub-bots-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle" });
  saveProjectRow(dir, { id: SUB, name: "Settings page", folder, avatar: "triangle", job: "Continue the settings page", parent: PROJECT, createdAt: 1_700_000_000_000, handoff: "toolu_1" });
  saveProjectRow(dir, { id: ROOM, name: "Discuss", folder, avatar: "triangle", job: "Talk", parent: PROJECT, ephemeral: true });
  saveProjectRow(dir, { id: PLUGIN_CHAT, name: "Paper", folder, avatar: "triangle", job: "Read", parent: PROJECT, plugin: "reading-coach" });
  saveProjectRow(dir, { id: TAB_CHAT, name: "Tab chat", folder, avatar: "triangle", job: "Tab", parent: PROJECT, tab: { owner: PROJECT, tabId: "t1" } });
  const own = join(folder, ".bot", "sub-bots", SUB);
  mkdirSync(join(own, "artifacts"), { recursive: true });
  writeFileSync(join(own, "memory.md"), "remember the dark theme");
  writeFileSync(join(own, "note.md"), "a note");
  writeFileSync(join(own, "scheduled-routines.json"), JSON.stringify([{ cron: "*/10 * * * *", task: "check" }]));
  mkdirSync(join(folder, ".bot", "subagents", "toolu_1"), { recursive: true });
  writeFileSync(join(folder, ".bot", "subagents", "toolu_1", "progress.md"), "Status: working\nhalf done\n");
  return { dir, folder, own };
}
const rows = (dir: string) => JSON.parse(readFileSync(Layout.projectsFile(dir), "utf8")) as Record<string, unknown>[];
const row = (dir: string, id: string) => rows(dir).find((candidate) => candidate.id === id)!;
const copy = (folder: string, name = "Settings page") => join(folder, RETIRED_EXPORT_DIR, name);

describe("retiring sub bots", () => {
  it("marks only a traditional sub bot retired and copies its chat, notes, progress and routines, with an INDEX.md", () => {
    const h = fixture();
    const report = retireSubBots(h.dir, readChat);
    expect(report).toEqual({ retired: 1, exported: 1, problems: [] });
    expect(row(h.dir, SUB)).toMatchObject({ retired: RETIRED_ON, retiredExport: `${RETIRED_EXPORT_DIR}/Settings page`, parent: PROJECT, job: "Continue the settings page" });
    for (const id of [PROJECT, ROOM, PLUGIN_CHAT, TAB_CHAT]) expect(row(h.dir, id)).not.toHaveProperty("retired");
    expect(rows(h.dir)).toHaveLength(5);
    const out = copy(h.folder);
    expect(readFileSync(join(out, "memory.md"), "utf8")).toBe("remember the dark theme");
    expect(readFileSync(join(out, "note.md"), "utf8")).toBe("a note");
    expect(readFileSync(join(out, "progress.md"), "utf8")).toContain("half done");
    expect(JSON.parse(readFileSync(join(out, "scheduled-routines.json"), "utf8"))).toEqual([{ cron: "*/10 * * * *", task: "check" }]);
    const chat = readFileSync(join(out, "chat.md"), "utf8");
    expect(chat).toContain("Make the settings page");
    expect(chat).toContain("Done: the page is in.");
    expect(chat).not.toContain("Made it.");
    const index = readFileSync(join(out, "INDEX.md"), "utf8");
    expect(index).toContain("# Settings page (retired sub bot)");
    expect(index).toContain("- Project bot: botling");
    expect(index).toMatch(/Progress status: working \(still marked as in progress/);
    expect(index).toContain("they no longer run");
    expect(index).toContain(`[artifacts/](../../../sub-bots/${SUB}/artifacts/)`);
    // Its own files stay where they were; the artifacts are linked, not copied.
    expect(existsSync(join(h.own, "memory.md"))).toBe(true);
    expect(existsSync(join(out, "artifacts"))).toBe(false);
  });

  it("a second run writes nothing, and the core never loads a retired row", async () => {
    const h = fixture();
    retireSubBots(h.dir, readChat);
    const before = readFileSync(Layout.projectsFile(h.dir), "utf8");
    writeFileSync(join(copy(h.folder), "chat.md"), "edited by the user");
    expect(retireSubBots(h.dir, readChat)).toEqual({ retired: 0, exported: 0, problems: [] });
    expect(readFileSync(Layout.projectsFile(h.dir), "utf8")).toBe(before);
    expect(readFileSync(join(copy(h.folder), "chat.md"), "utf8")).toBe("edited by the user");
    const core = new Core({ dataDir: h.dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      const ids = core.snapshot().bots.map((bot) => bot.id);
      expect(ids).not.toContain(SUB);
      expect(ids).toEqual(expect.arrayContaining([PROJECT, ROOM, PLUGIN_CHAT, TAB_CHAT]));
      expect(core.snapshot().bots.find((bot) => bot.id === PROJECT)!.subagentRows.map((r) => r.id)).not.toContain(SUB);
    } finally { await core.shutdown(); }
  });

  it("a copy cut short is finished by the next run, without writing over a file already there", () => {
    const h = fixture();
    mkdirSync(copy(h.folder), { recursive: true });
    writeFileSync(join(copy(h.folder), "memory.md"), "kept");
    updateProjectRow(h.dir, SUB, { retired: RETIRED_ON });
    expect(retireSubBots(h.dir, readChat)).toEqual({ retired: 0, exported: 1, problems: [] });
    expect(readFileSync(join(copy(h.folder), "memory.md"), "utf8")).toBe("kept");
    expect(existsSync(join(copy(h.folder), "INDEX.md"))).toBe(true);
    expect(row(h.dir, SUB).retiredExport).toBe(`${RETIRED_EXPORT_DIR}/Settings page`);
  });

  it("refuses a link in place of the copy's folder or of a file, and still retires the row (the copy is tried again next start)", () => {
    const h = fixture();
    const elsewhere = tempDir("retire-sub-bots-elsewhere");
    mkdirSync(join(h.folder, RETIRED_EXPORT_DIR), { recursive: true });
    symlinkSync(elsewhere, copy(h.folder));
    const report = retireSubBots(h.dir, readChat);
    expect(report.retired).toBe(1);
    expect(report.exported).toBe(0);
    expect(report.problems.join("\n")).toMatch(/is a link or not a folder/);
    expect(row(h.dir, SUB)).toMatchObject({ retired: RETIRED_ON });
    expect(row(h.dir, SUB)).not.toHaveProperty("retiredExport");
    expect(existsSync(join(elsewhere, "chat.md"))).toBe(false);

    // A link where a source file was: not followed, not copied.
    const g = fixture();
    writeFileSync(join(elsewhere, "secret.md"), "not mine");
    symlinkSync(join(elsewhere, "secret.md"), join(g.own, "routines.cron"));
    expect(retireSubBots(g.dir, readChat).exported).toBe(1);
    expect(existsSync(join(copy(g.folder), "routines.cron"))).toBe(false);
    // A link already sitting where a copied file goes is left alone (wx).
    const k = fixture();
    mkdirSync(copy(k.folder), { recursive: true });
    symlinkSync(join(elsewhere, "secret.md"), join(copy(k.folder), "note.md"));
    retireSubBots(k.dir, readChat);
    expect(readFileSync(join(elsewhere, "secret.md"), "utf8")).toBe("not mine");
  });

  it("copies nothing through a linked progress folder or a linked sub bot folder", () => {
    const elsewhere = tempDir("retire-sub-bots-outside");
    for (const name of ["progress.md", "memory.md", "note.md", "routines.cron", "scheduled-routines.json"]) writeFileSync(join(elsewhere, name), "outside");
    // .bot/subagents/<token> is a link: its progress.md is not copied, the rest is.
    const h = fixture();
    rmSync(join(h.folder, ".bot", "subagents", "toolu_1"), { recursive: true });
    symlinkSync(elsewhere, join(h.folder, ".bot", "subagents", "toolu_1"));
    expect(retireSubBots(h.dir, readChat).exported).toBe(1);
    expect(existsSync(join(copy(h.folder), "progress.md"))).toBe(false);
    expect(readFileSync(join(copy(h.folder), "memory.md"), "utf8")).toBe("remember the dark theme");
    // .bot/sub-bots/<id> is a link: none of its files is copied.
    const g = fixture();
    rmSync(g.own, { recursive: true });
    symlinkSync(elsewhere, g.own);
    expect(retireSubBots(g.dir, readChat).exported).toBe(1);
    for (const name of ["memory.md", "note.md", "routines.cron", "scheduled-routines.json"]) expect(existsSync(join(copy(g.folder), name))).toBe(false);
    expect(readFileSync(join(copy(g.folder), "progress.md"), "utf8")).toContain("half done");
  });

  it("a sub bot named \"..\" or \".\" is copied to \"sub bot\", never into .bot/artifacts itself", () => {
    for (const name of ["..", "."]) {
      const h = fixture();
      updateProjectRow(h.dir, SUB, { name });
      expect(retireSubBots(h.dir, readChat).exported).toBe(1);
      expect(row(h.dir, SUB).retiredExport).toBe(`${RETIRED_EXPORT_DIR}/sub bot`);
      expect(existsSync(join(copy(h.folder, "sub bot"), "INDEX.md"))).toBe(true);
      expect(existsSync(join(h.folder, ".bot", "artifacts", "INDEX.md"))).toBe(false);
      expect(existsSync(join(h.folder, RETIRED_EXPORT_DIR, "INDEX.md"))).toBe(false);
    }
  });

  it("two sub bots of one project with one name get separate folders; a missing project folder waits for the next start", () => {
    const h = fixture();
    saveProjectRow(h.dir, { id: TWIN, name: "settings page", folder: h.folder, avatar: "triangle", job: "again", parent: PROJECT });
    retireSubBots(h.dir, readChat);
    expect(row(h.dir, SUB).retiredExport).toBe(`${RETIRED_EXPORT_DIR}/Settings page (A1B2C3D4)`);
    expect(row(h.dir, TWIN).retiredExport).toBe(`${RETIRED_EXPORT_DIR}/settings page (B2C3D4E5)`);
    const g = fixture();
    updateProjectRow(g.dir, SUB, { folder: "file:///nowhere/at/all/" });
    expect(retireSubBots(g.dir, readChat)).toEqual({ retired: 1, exported: 0, problems: [] });
    expect(row(g.dir, SUB)).not.toHaveProperty("retiredExport");
  });

  it("reads the chat from the bot's own store at start (the 2.x files here)", async () => {
    const h = fixture();
    new FileBotStore(Layout.bot(h.dir, SUB)).saveMessages([line("C3D4E5F6-0000-4000-8000-000000000009", "user", "from the store")]);
    const core = new Core({ dataDir: h.dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
      routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    await core.shutdown();
    expect(readFileSync(join(copy(h.folder), "chat.md"), "utf8")).toContain("from the store");
    expect(row(h.dir, SUB)).toMatchObject({ retired: RETIRED_ON });
  });
});
