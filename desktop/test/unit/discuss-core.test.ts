// /discuss (core half): a throw-away sub bot under a project bot. Made by `subbot.discuss` (no first message, no note to the
// project bot, hidden from every list that names the project bot's sub bots), closed by `subbot.close` with the user's choice
// of deleting its scratch files (memory.md, note.md, progress.md ... but never archive/).
import { describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotView, Command } from "../../src/contract";
import { Core } from "../../src/core/server";
import { Bot } from "../../src/core/bot";
import { botPrompts, desktopPrompts } from "../../src/core/prompts";
import { folderURLText, saveProjectRow } from "../../src/core/projects";
import { DISCUSSION_NAME, DISCUSSION_TEXT, deleteDiscussionFiles } from "../../src/core/discussion";
import { handoffFolder, progressFile } from "../../src/core/sub-bots";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { Layout } from "../../src/core/store/workspace";
import { tempDir } from "../helpers";
import { conversationsInternals, coreInternals, forceEngine, foreign } from "../helpers/typed-fakes";
import type { AgentHead } from "../../src/core/bot/types";

const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const SUB = "A1B2C3D4-0000-4000-8000-000000000001";

function fixture(extra: { sub?: boolean } = {}) {
  const dir = tempDir("discuss");
  const folder = tempDir("discuss-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle" });
  if (extra.sub) saveProjectRow(dir, { id: SUB, name: "Settings page", folder, avatar: "triangle", job: "Continue the settings page", parent: PROJECT, createdAt: 1_700_000_000_000, handoff: "a1b2c3" });
  const open = () => new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  return { dir, folder, open };
}
const bots = (core: Core): Map<string, Bot> => core.bots;
const profileOf = (core: Core, id: string) => core.profiles.find((p) => p.id === id)!;
const handle = async (core: Core, cmd: unknown): Promise<any> => core.handle(Command.parse(cmd), new AbortController().signal);
const activated = async (core: Core) => { await handle(core, { type: "boot.commit" }); return core; };
const notesOf = (folder: string, id: string) => join(folder, ".bot", "sub-bots", id);

/** Makes the scratch files of a bot's room, as the bot itself would have: memory, note, routines, progress, an attachment, and an archive. */
function scratch(folder: string, id: string) {
  const root = notesOf(folder, id);
  mkdirSync(join(root, "archive"), { recursive: true });
  mkdirSync(join(root, "artifacts"), { recursive: true });
  mkdirSync(join(root, "attachments"), { recursive: true });
  writeFileSync(join(root, "memory.md"), "# Current status\n- x\n");
  writeFileSync(join(root, "note.md"), "my note");
  writeFileSync(join(root, "routines.cron"), "0 * * * * x");
  writeFileSync(join(root, "artifacts", "a.html"), "<p>a</p>");
  writeFileSync(join(root, "attachments", "pic.png"), "png");
  writeFileSync(join(root, "archive", "2026-11-01.md"), "kept");
  mkdirSync(handoffFolder(folder, id), { recursive: true });
  writeFileSync(progressFile(folder, id), "Status: working\n");
  writeFileSync(join(handoffFolder(folder, id), "handoff.md"), "handoff");
}

describe("subbot.discuss: the room that is made", () => {
  it("is an ephemeral sub bot named Discuss on the project bot's engine, with the discussion job and instructions, and the id comes back", async () => {
    const h = fixture(), core = await activated(h.open());
    try {
      const parent = bots(core).get(PROJECT)!;
      forceEngine(parent, "codex");
      const result = await handle(core, { type: "subbot.discuss", botId: PROJECT });
      expect(result).toEqual({ subBotId: expect.any(String) });
      const sub = bots(core).get(result.subBotId)!;
      expect(sub.profile).toMatchObject({ parent: PROJECT, name: DISCUSSION_NAME, ephemeral: true, job: DISCUSSION_TEXT, folder: h.folder });
      expect(DISCUSSION_NAME).toBe("Discuss");
      expect(sub.engine).toBe("codex");
      // The instructions file holds the same text (one constant), and the profile points at it.
      const file = sub.profile.instructionsFile!;
      expect(file).toBe(join(notesOf(h.folder, sub.id), "instructions.md"));
      expect(readFileSync(file, "utf8")).toBe(DISCUSSION_TEXT);
      const row = JSON.parse(readFileSync(join(h.dir, "projects.json"), "utf8")).find((x: any) => x.id === sub.id);
      expect(row).toMatchObject({ parent: PROJECT, ephemeral: true, job: DISCUSSION_TEXT });
      expect(row.handoff).toBeUndefined();
      // Its view carries the flag, and is still a valid BotView; the project bot's rows list it (the room opens from there).
      const view = core.snapshot().bots.find((bot) => bot.id === sub.id)!;
      expect(BotView.safeParse(view).success).toBe(true);
      expect(view).toMatchObject({ parent: PROJECT, ephemeral: true });
      expect(core.snapshot().bots.find((bot) => bot.id === PROJECT)!.ephemeral).toBeUndefined();
      expect(core.snapshot().bots.find((bot) => bot.id === PROJECT)!.subagentRows.some((r) => r.subBot === sub.id)).toBe(true);
      // The engine and the prompt it is given say what the room is.
      const system = desktopPrompts(botPrompts({ profile: sub.profile, parentName: "botling", engine: "claude" }), sub.profile, "claude").system;
      expect(system).toContain(`Job: ${DISCUSSION_TEXT}`);
      expect(system).toContain(file);
      // A second one is numbered.
      const second = await handle(core, { type: "subbot.discuss", botId: PROJECT });
      expect(bots(core).get(second.subBotId)!.profile.name).toBe("Discuss 2");
    } finally { await core.shutdown(); }
  });

  it("says nothing to anyone: no first message to it, no note or notice to the project bot or the main bot", async () => {
    const h = fixture(), core = await activated(h.open());
    const relay = vi.spyOn(Bot.prototype, "relay").mockImplementation((() => ({ messageId: "m", turnId: "t" })) as never);
    try {
      const parent = bots(core).get(PROJECT)!;
      const main = core.mainBot()!;
      const said: string[] = [];
      for (const bot of [parent, main]) {
        vi.spyOn(bot, "appNotice").mockImplementation(((text: string) => { said.push(text); return "n"; }) as never);
        vi.spyOn(bot, "queueNote").mockImplementation((text: string) => { said.push(text); });
      }
      const { subBotId } = await handle(core, { type: "subbot.discuss", botId: PROJECT });
      expect(relay).not.toHaveBeenCalled();
      expect(bots(core).get(subBotId)!.view().lastActivity).toBeNull();
      expect(said).toEqual([]);
      const closed = await handle(core, { type: "subbot.close", botId: subBotId });
      expect(closed).toEqual({ closed: true, parentBotId: PROJECT, returned: 0, stopped: 0 });
      expect(said).toEqual([]);
      expect(bots(core).has(subBotId)).toBe(false);
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });

  it.each([
    ["the main bot", () => MAIN_BOT_ID, "forbidden"],
    ["Maintainer", (core: Core) => core.maintainerId, "forbidden"],
    ["a sub bot", () => SUB, "bad_request"],
    ["no such bot", () => "A1B2C3D4-0000-4000-8000-0000000000FF", "not_found"],
  ])("is refused under %s, and nothing is made", async (_name, pick, code) => {
    const h = fixture({ sub: true }), core = await activated(h.open());
    try {
      const before = core.profiles.length;
      const rooms = () => existsSync(join(h.folder, ".bot", "sub-bots")) ? readdirSync(join(h.folder, ".bot", "sub-bots")) : [];
      const files = rooms();
      await expect(handle(core, { type: "subbot.discuss", botId: pick(core) })).rejects.toMatchObject({ code });
      expect(core.profiles).toHaveLength(before);
      expect(rooms()).toEqual(files);
    } finally { await core.shutdown(); }
  });

  it("is refused for a bot of its own and for a project whose folder is gone, and nothing is made or created", async () => {
    const h = fixture();
    const OWN = "A1B2C3D4-0000-4000-8000-0000000000E1", GONE = "A1B2C3D4-0000-4000-8000-0000000000E2";
    const gone = join(tempDir("discuss-gone"), "no-such-folder");
    saveProjectRow(h.dir, { id: OWN, name: "Helper", folder: h.folder, avatar: "square", job: "helps" });
    saveProjectRow(h.dir, { id: GONE, name: "Lost", folder: gone, avatar: "circle" });
    const core = await activated(h.open());
    try {
      const before = core.profiles.length;
      await expect(handle(core, { type: "subbot.discuss", botId: OWN })).rejects.toMatchObject({ code: "bad_request" });
      expect(profileOf(core, GONE).problem).toBeTruthy();
      await expect(handle(core, { type: "subbot.discuss", botId: GONE })).rejects.toMatchObject({ code: "conflict" });
      expect(core.profiles).toHaveLength(before);
      // Starting the head already makes the folder of a project bot (its chat archive, `Bot.activateStartup`), so the folder itself says nothing:
      // what the refusal promises is that no room was made under it.
      expect(existsSync(join(gone, ".bot", "sub-bots"))).toBe(false);
      expect(existsSync(join(h.folder, ".bot", "sub-bots"))).toBe(false);
    } finally { await core.shutdown(); }
  });

  it("keeps its flag across a restart: the profile, the view and the row", async () => {
    const h = fixture();
    const first = await activated(h.open());
    const { subBotId } = await handle(first, { type: "subbot.discuss", botId: PROJECT });
    await first.shutdown();
    const second = h.open();
    try {
      expect(profileOf(second, subBotId)).toMatchObject({ parent: PROJECT, ephemeral: true, name: "Discuss", job: DISCUSSION_TEXT });
      expect(second.snapshot().bots.find((bot) => bot.id === subBotId)).toMatchObject({ parent: PROJECT, ephemeral: true });
      // A sub bot made the ordinary way has no flag, before or after.
      expect(profileOf(second, PROJECT).ephemeral).toBeUndefined();
    } finally { await second.shutdown(); }
  });
});

describe("a room is kept out of what names the project bot's sub bots", () => {
  async function withRoom(extra: { sub?: boolean } = {}) {
    const h = fixture(extra), core = await activated(h.open());
    const { subBotId } = await handle(core, { type: "subbot.discuss", botId: PROJECT });
    return { h, core, subBotId };
  }

  it("the project bot's wake note lists the ordinary sub bots but never the room", async () => {
    const r = await withRoom({ sub: true });
    try {
      const note = coreInternals(r.core).subBotNote(profileOf(r.core, PROJECT));
      expect(note).toContain("Settings page");
      expect(note).not.toContain(DISCUSSION_NAME);
      expect(note).not.toContain(r.subBotId);
    } finally { await r.core.shutdown(); }
    const alone = await withRoom();
    try { expect(coreInternals(alone.core).subBotNote(profileOf(alone.core, PROJECT))).toBe(""); } finally { await alone.core.shutdown(); }
  });

  it("an @ in any chat cannot reach it, by its name or its full path (an ordinary sub bot still can)", async () => {
    const r = await withRoom({ sub: true });
    try {
      const conversations = conversationsInternals(r.core.conversations);
      for (const chat of [PROJECT, SUB, r.subBotId]) {
        expect(conversations.resolveMention("@Discuss hello", chat), `@Discuss in ${chat}`).toEqual({ kind: "unknown" });
        // "@botling/Discuss" starts with the project bot's own name: at most that bot is named, never the room.
        const full = conversations.resolveMention("@botling/Discuss hello", chat);
        expect("member" in full ? full.member.id : null, `@botling/Discuss in ${chat}`).not.toBe(r.subBotId);
      }
      expect(conversations.resolveMention("@Settings page hello", PROJECT)).toMatchObject({ kind: "bot", member: { id: SUB } });
    } finally { await r.core.shutdown(); }
  });

  it("the project bot's <remove-sub-bot> does not find it, nor does its progress file make it report", async () => {
    const r = await withRoom();
    try {
      const parent = bots(r.core).get(PROJECT)!;
      const said: string[] = [];
      vi.spyOn(parent, "appNotice").mockImplementation(((text: string) => { said.push(text); return "n"; }) as never);
      vi.spyOn(parent, "queueNote").mockImplementation((text: string) => { said.push(text); });
      await r.core.removeSubBotRequested(parent, { name: "discuss" });
      expect(bots(r.core).has(r.subBotId)).toBe(true);
      expect(said.join("\n")).toContain('you have no sub bot named "discuss"');
      said.length = 0;
      mkdirSync(handoffFolder(r.h.folder, r.subBotId), { recursive: true });
      writeFileSync(progressFile(r.h.folder, r.subBotId), "Status: done\n");
      r.core.subBotReplied(bots(r.core).get(r.subBotId)!);
      expect(said).toEqual([]);
      expect([...coreInternals(r.core).subBotsReported]).toEqual([]);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("removing the project bot takes the room with it without a notice about it in the main bot's chat", async () => {
    const r = await withRoom();
    try {
      const said: string[] = [];
      vi.spyOn(r.core.mainBot()!, "appNotice").mockImplementation(((text: string) => { said.push(text); return "n"; }) as never);
      await r.core.removeBot(PROJECT);
      expect(bots(r.core).has(r.subBotId)).toBe(false);
      expect(said.some((text) => text.includes(DISCUSSION_NAME))).toBe(false);
      expect(said.some((text) => text.includes("botling"))).toBe(true);
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });

  it("going idle ends its head without tidying memory; an ordinary sub bot's idle tidy still runs", async () => {
    const r = await withRoom({ sub: true });
    try {
      const sleepOf = async (id: string) => {
        const bot = bots(r.core).get(id)!;
        const head = { running: true, finish() { head.running = false; }, exited: Promise.resolve(), terminate: async () => {} };
        bot.headRun.head = foreign<AgentHead>(head);
        const tidy = vi.spyOn(bot.headRun, "maintenance").mockResolvedValue("OK");
        await bot.sleep({ tidyMs: 50 });
        return { tidied: tidy.mock.calls.length, ended: !head.running };
      };
      expect(await sleepOf(r.subBotId)).toEqual({ tidied: 0, ended: true });
      expect(await sleepOf(SUB)).toEqual({ tidied: 1, ended: true });
    } finally { vi.restoreAllMocks(); await r.core.shutdown(); }
  });
});

describe("subbot.close with deleteFiles", () => {
  const exists = (folder: string, id: string, ...rest: string[]) => existsSync(join(notesOf(folder, id), ...rest));

  it("deletes the room's memory, note, routines, artifacts, attachments, instructions, progress and handoff, and keeps archive/ and the chat archive", async () => {
    const h = fixture(), core = await activated(h.open());
    try {
      const { subBotId } = await handle(core, { type: "subbot.discuss", botId: PROJECT });
      scratch(h.folder, subBotId);
      const chatArchive = join(h.dir, "projects", subBotId);
      const result = await handle(core, { type: "subbot.close", botId: subBotId, deleteFiles: true });
      expect(result).toEqual({ closed: true, parentBotId: PROJECT, returned: 0, stopped: 0, filesDeleted: true });
      expect(bots(core).has(subBotId)).toBe(false);
      for (const gone of ["memory.md", "note.md", "routines.cron", "instructions.md", "artifacts", "attachments"]) expect(exists(h.folder, subBotId, gone), gone).toBe(false);
      expect(existsSync(progressFile(h.folder, subBotId))).toBe(false);
      expect(existsSync(join(handoffFolder(h.folder, subBotId), "handoff.md"))).toBe(false);
      expect(readFileSync(join(notesOf(h.folder, subBotId), "archive", "2026-11-01.md"), "utf8")).toBe("kept");
      expect(existsSync(chatArchive)).toBe(true);
      // Nothing outside the room's own folders was touched.
      expect(existsSync(join(h.folder, ".bot"))).toBe(true);
    } finally { await core.shutdown(); }
  });

  it("without deleteFiles (or with false) it deletes nothing, as before", async () => {
    for (const extra of [{}, { deleteFiles: false }]) {
      const h = fixture(), core = await activated(h.open());
      try {
        const { subBotId } = await handle(core, { type: "subbot.discuss", botId: PROJECT });
        scratch(h.folder, subBotId);
        const result = await handle(core, { type: "subbot.close", botId: subBotId, ...extra });
        expect(result).toEqual({ closed: true, parentBotId: PROJECT, returned: 0, stopped: 0 });
        for (const kept of ["memory.md", "note.md", "routines.cron", "instructions.md", "artifacts/a.html", "attachments/pic.png", "archive/2026-11-01.md"]) expect(exists(h.folder, subBotId, kept), kept).toBe(true);
        expect(existsSync(progressFile(h.folder, subBotId))).toBe(true);
      } finally { await core.shutdown(); }
    }
  });

  it("refuses a sub bot that is not a room, before closing anything, and deletes nothing", async () => {
    const h = fixture({ sub: true }), core = await activated(h.open());
    try {
      scratch(h.folder, SUB);
      await expect(handle(core, { type: "subbot.close", botId: SUB, deleteFiles: true })).rejects.toMatchObject({ code: "bad_request" });
      expect(bots(core).has(SUB)).toBe(true);
      expect(exists(h.folder, SUB, "memory.md")).toBe(true);
      expect(existsSync(progressFile(h.folder, SUB))).toBe(true);
      // Closed the usual way it still tells the project bot, and keeps every file.
      const parent = bots(core).get(PROJECT)!;
      const said: string[] = [];
      vi.spyOn(parent, "appNotice").mockImplementation(((text: string) => { said.push(text); return "n"; }) as never);
      expect(await handle(core, { type: "subbot.close", botId: SUB })).toEqual({ closed: true, parentBotId: PROJECT, returned: 0, stopped: 0 });
      expect(said.join("\n")).toContain('Closed the sub bot "Settings page"');
      expect(exists(h.folder, SUB, "memory.md")).toBe(true);
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });

  it("a project bot's own files are never touched, and a bad deleteFiles is a bad request", async () => {
    const h = fixture(), core = await activated(h.open());
    try {
      writeFileSync(join(h.folder, ".bot", "memory.md"), "project memory");
      const { subBotId } = await handle(core, { type: "subbot.discuss", botId: PROJECT });
      await handle(core, { type: "subbot.close", botId: subBotId, deleteFiles: true });
      expect(readFileSync(join(h.folder, ".bot", "memory.md"), "utf8")).toBe("project memory");
      expect(Command.safeParse({ type: "subbot.close", botId: subBotId, deleteFiles: "yes" }).success).toBe(false);
    } finally { await core.shutdown(); }
  });
});

describe("deleteDiscussionFiles", () => {
  it("keeps archive/, removes the rest, and reports true; a second call finds nothing and is still true", () => {
    const folder = tempDir("discuss-del");
    const id = "A1B2C3D4-0000-4000-8000-0000000000AA";
    scratch(folder, id);
    expect(deleteDiscussionFiles(folder, id)).toBe(true);
    expect(existsSync(join(notesOf(folder, id), "memory.md"))).toBe(false);
    expect(existsSync(join(notesOf(folder, id), "archive", "2026-11-01.md"))).toBe(true);
    expect(existsSync(handoffFolder(folder, id))).toBe(false);
    expect(deleteDiscussionFiles(folder, id)).toBe(true);
  });

  it("refuses an id that is not a plain name, so it can never leave .bot/sub-bots", () => {
    const folder = tempDir("discuss-del-bad");
    mkdirSync(join(folder, ".bot", "sub-bots"), { recursive: true });
    writeFileSync(join(folder, ".bot", "keep.md"), "keep");
    for (const bad of ["..", ".", "../..", "a/b", "", "x".repeat(65)]) expect(deleteDiscussionFiles(folder, bad), bad).toBe(false);
    expect(readFileSync(join(folder, ".bot", "keep.md"), "utf8")).toBe("keep");
  });

  it("does not follow a symlinked room folder or sub-bots folder out of the project", () => {
    const folder = tempDir("discuss-del-link");
    const outside = tempDir("discuss-del-outside");
    writeFileSync(join(outside, "precious.md"), "precious");
    const id = "A1B2C3D4-0000-4000-8000-0000000000BB";
    // The room is a link to a folder elsewhere.
    mkdirSync(join(folder, ".bot", "sub-bots"), { recursive: true });
    symlinkSync(outside, join(folder, ".bot", "sub-bots", id));
    expect(deleteDiscussionFiles(folder, id)).toBe(false);
    expect(existsSync(join(outside, "precious.md"))).toBe(true);
    // The whole sub-bots folder is a link.
    const other = tempDir("discuss-del-link2");
    mkdirSync(join(other, ".bot"), { recursive: true });
    mkdirSync(join(outside, id), { recursive: true });
    writeFileSync(join(outside, id, "memory.md"), "precious too");
    symlinkSync(outside, join(other, ".bot", "sub-bots"));
    expect(deleteDiscussionFiles(other, id)).toBe(false);
    expect(existsSync(join(outside, id, "memory.md"))).toBe(true);
  });
});

describe("deleteDiscussionFiles: more probes", () => {
  const ID = "A1B2C3D4-0000-4000-8000-0000000000CC";

  it("does not follow a symlinked .bot/subagents/<id> out of the project", () => {
    const folder = tempDir("discuss-del-progress");
    const outside = tempDir("discuss-del-progress-outside");
    writeFileSync(join(outside, "progress.md"), "precious");
    mkdirSync(join(notesOf(folder, ID), "archive"), { recursive: true });
    writeFileSync(join(notesOf(folder, ID), "memory.md"), "m");
    mkdirSync(join(folder, ".bot", "subagents"), { recursive: true });
    symlinkSync(outside, join(folder, ".bot", "subagents", ID));
    expect(deleteDiscussionFiles(folder, ID)).toBe(false);
    expect(readFileSync(join(outside, "progress.md"), "utf8")).toBe("precious");
    // The room's own files are still deleted: a bad progress folder does not stop it.
    expect(existsSync(join(notesOf(folder, ID), "memory.md"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("one entry that cannot be removed does not stop the others, and the answer is false", () => {
    const folder = tempDir("discuss-del-partial");
    const room = notesOf(folder, ID);
    mkdirSync(join(room, "locked"), { recursive: true });
    mkdirSync(join(room, "archive"), { recursive: true });
    writeFileSync(join(room, "locked", "inside.md"), "x");
    for (const name of ["a.md", "z.md", "memory.md"]) writeFileSync(join(room, name), name);
    mkdirSync(handoffFolder(folder, ID), { recursive: true });
    writeFileSync(progressFile(folder, ID), "Status: working\n");
    chmodSync(join(room, "locked"), 0o500);
    try {
      expect(deleteDiscussionFiles(folder, ID)).toBe(false);
      expect(readdirSync(room).sort()).toEqual(["archive", "locked"]);
      expect(existsSync(progressFile(folder, ID))).toBe(false);
    } finally { chmodSync(join(room, "locked"), 0o700); }
  });
});

describe("subbot.close with deleteFiles: order", () => {
  it("the room's bot is stopped before its files are deleted, so whatever it writes while stopping does not survive", async () => {
    const h = fixture(), core = await activated(h.open());
    try {
      const { subBotId } = await handle(core, { type: "subbot.discuss", botId: PROJECT });
      const bot = bots(core).get(subBotId)!;
      const real = bot.shutdown.bind(bot);
      vi.spyOn(bot, "shutdown").mockImplementation((async (...args: Parameters<Bot["shutdown"]>) => {
        await real(...args);
        mkdirSync(notesOf(h.folder, subBotId), { recursive: true });
        writeFileSync(join(notesOf(h.folder, subBotId), "memory.md"), "written while stopping");
      }) as never);
      await handle(core, { type: "subbot.close", botId: subBotId, deleteFiles: true });
      expect(existsSync(join(notesOf(h.folder, subBotId), "memory.md"))).toBe(false);
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });
});

describe("saveProjectRow", () => {
  it("keeps the ephemeral flag only on a sub bot's row", () => {
    const dir = tempDir("discuss-save");
    const folder = tempDir("discuss-save-project");
    saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle", ephemeral: true });
    saveProjectRow(dir, { id: SUB, name: "Room", folder, avatar: "triangle", job: "j", parent: PROJECT, createdAt: 1, ephemeral: true });
    const rows = JSON.parse(readFileSync(Layout.projectsFile(dir), "utf8"));
    expect(rows.find((row: any) => row.id === PROJECT).ephemeral).toBeUndefined();
    expect(rows.find((row: any) => row.id === SUB).ephemeral).toBe(true);
  });
});

describe("a hand-written projects.json", () => {
  it("gives the flag only to a sub bot whose ephemeral is exactly true", () => {
    const dir = tempDir("discuss-rows");
    const folder = tempDir("discuss-rows-project");
    mkdirSync(join(folder, ".bot"), { recursive: true });
    const row = (id: string, name: string, more: object) => ({ id, name, folder: folderURLText(folder), avatar: "triangle", ...more });
    const TOP = "98BDBF26-850C-4521-AEB4-CCF9073E8BD1", YES = "A1B2C3D4-0000-4000-8000-0000000000D1", TRUE = "A1B2C3D4-0000-4000-8000-0000000000D2";
    writeFileSync(Layout.projectsFile(dir), JSON.stringify([
      row(PROJECT, "botling", {}),
      row(TOP, "Loose", { ephemeral: true }),
      row(YES, "Yes room", { job: "j", parent: PROJECT, createdAt: 1, ephemeral: "yes" }),
      row(TRUE, "True room", { job: "j", parent: PROJECT, createdAt: 1, ephemeral: true }),
    ]));
    const core = new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true, routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
    try {
      expect(profileOf(core, TOP).ephemeral).toBeUndefined();
      expect(profileOf(core, YES).ephemeral).toBeUndefined();
      expect(profileOf(core, TRUE).ephemeral).toBe(true);
      const views = core.snapshot().bots;
      expect(views.find((bot) => bot.id === TOP)!.ephemeral).toBeUndefined();
      expect(views.find((bot) => bot.id === YES)!.ephemeral).toBeUndefined();
      expect(views.find((bot) => bot.id === TRUE)!.ephemeral).toBe(true);
      expect(BotView.safeParse(views.find((bot) => bot.id === TRUE)).success).toBe(true);
    } finally { void core.shutdown(); }
  });
});
