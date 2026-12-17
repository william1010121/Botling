// Child chats (a hidden chat under a project bot: a /discuss room, a plugin's chat; once also a sub bot): a full bot the
// left column does not list, in its project's folder, skipped by every walk over the bots, gone with its project bot. And
// what its prompt says. Sub bots themselves were removed on 2026-12-18 (retire-sub-bots.test.ts has their rows).
import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BotView } from "../../src/contract";
import { Core } from "../../src/core/server";
import { Bot } from "../../src/core/bot";
import { botPrompts, desktopPrompts, RELAY_PREFIX } from "../../src/core/prompts";
import { saveProjectRow } from "../../src/core/projects";
import { projectProfile } from "../../src/core/store/workspace";
import { MAIN_BOT_ID } from "../../src/core/store/records";
import { tempDir } from "../helpers";

const PROJECT = "98BDBF26-850C-4521-AEB4-CCF9073E8BD0";
const CHAT = "A1B2C3D4-0000-4000-8000-000000000001";

function fixture() {
  const dir = tempDir("child-chat");
  const folder = tempDir("child-chat-project");
  mkdirSync(join(folder, ".bot"), { recursive: true });
  saveProjectRow(dir, { id: PROJECT, name: "botling", folder, avatar: "triangle" });
  // A plugin's chat (bots.create with a parent): it stays a live child chat.
  saveProjectRow(dir, { id: CHAT, name: "Settings page", folder, avatar: "triangle", job: "Continue the settings page", plugin: "reading-coach", parent: PROJECT, createdAt: 1_700_000_000_000 });
  const open = () => new Core({ dataDir: dir, headConfig() { throw new Error("No agent allowed"); }, emit() {}, deferStartup: true,
    routineTickMs: 0, componentScanMs: 0, waitingScanMs: 0, watchMs: 0, quitTidyMs: 0 });
  return { dir, folder, open };
}
const bots = (core: Core): Map<string, Bot> => core.bots;

describe("a child chat in the core", () => {
  it("is a full bot hidden from the left column: its view names its project bot, and the project bot's rows list it", async () => {
    const h = fixture(), core = h.open();
    try {
      const snapshot = core.snapshot();
      const chat = snapshot.bots.find((bot) => bot.id === CHAT)!;
      expect(BotView.safeParse(chat).success).toBe(true);
      expect(chat.parent).toBe(PROJECT);
      expect(snapshot.bots.find((bot) => bot.id === PROJECT)!.parent ?? null).toBeNull();
      const row = snapshot.bots.find((bot) => bot.id === PROJECT)!.subagentRows.find((r) => r.id === CHAT)!;
      expect(row).toMatchObject({ subBot: CHAT, title: "Settings page", status: "running", prompt: "Continue the settings page" });
      expect(chat.subagentRows).toEqual([]);
    } finally { await core.shutdown(); }
  });

  it("shares the folder but keeps its own notes, memory and tools", () => {
    const profile = projectProfile("/data", { id: CHAT, name: "S", folder: "/tmp", avatar: "x", job: "j", parent: PROJECT });
    expect(profile.parent).toBe(PROJECT);
    expect(profile.memoryPath).toBe(`.bot/sub-bots/${CHAT}/memory.md`);
    expect(profile.tools).toContain("Bash");
    expect(profile.role).toBe("bot");
  });

  it("is skipped by every walk over the bots: briefing, inboxes, waiting", async () => {
    const h = fixture(), core = h.open();
    try {
      expect(core.projectBriefing()).not.toContain("Settings page");
      expect(core.projectBriefing()).toContain("botling");
      // The folder's inbox is the project bot's: delivered once, to it, never to the child chat.
      writeFileSync(join(h.folder, ".bot", "inbox.md"), "do the thing");
      const relayed: string[] = [];
      for (const [id, bot] of bots(core)) vi.spyOn(bot, "relay").mockImplementation(() => { relayed.push(id); return { messageId: "m", turnId: "t" }; });
      core.deliverInboxes();
      expect(relayed).toEqual([PROJECT]);
      expect(core.waiting().items.map((item) => item.botId)).not.toContain(CHAT);
      expect(await core.addProject(h.folder)).toEqual({ botId: PROJECT, added: false });
    } finally { vi.restoreAllMocks(); await core.shutdown(); }
  });

  it("removing the project bot removes its child chats", async () => {
    const h = fixture(), core = h.open();
    try {
      await core.removeBot(PROJECT);
      expect(bots(core).has(CHAT)).toBe(false);
      expect(core.snapshot().bots.map((bot) => bot.id)).not.toContain(CHAT);
    } finally { await core.shutdown(); }
  });
});

describe("prompts", () => {
  const manager = { name: "botling", role: "manager" as "main" | "manager" | "bot", folder: "/p", memoryPath: ".bot/memory.md", job: null, id: PROJECT };
  const chat = { ...manager, name: "Settings page", role: "bot" as "main" | "manager" | "bot", job: "Continue it", id: CHAT, parent: PROJECT, memoryPath: `.bot/sub-bots/${CHAT}/memory.md` };
  const desktop = (profile: Parameters<typeof botPrompts>[0]["profile"] & Parameters<typeof desktopPrompts>[1], engine: "claude" | "codex" | "agy" = "claude") => desktopPrompts(botPrompts({ profile, engine }), profile, engine).system;
  it("lists the bot's own .bot/ files in <bot>", () => {
    expect(botPrompts({ profile: manager }).system).toContain("Your files: .bot/memory.md, .bot/routines.cron, .bot/inbox.md, .bot/artifacts/, .bot/card-scripts/");
  });
  it("Claude and Codex bots (except main) own .bot/card-scripts/; Antigravity and main do not (L-023)", () => {
    const mainBot = { ...manager, name: "main", role: "main" as "main" | "manager" | "bot", memoryPath: "memory.md" };
    const own = { ...manager, role: "bot" as "main" | "manager" | "bot", job: "Do it", id: "11111111-1111-4111-8111-111111111111" };
    for (const engine of ["claude", "codex"] as const) {
      for (const profile of [manager, own, chat]) {
        expect(desktop(profile, engine), `${engine}/${profile.role}`).toContain(".bot/card-scripts/");
      }
    }
    for (const profile of [manager, own]) {
      expect(desktop(profile, "agy"), `agy/${profile.role}`).not.toContain("card-scripts");
    }
    expect(desktop(mainBot)).not.toContain("card-scripts");
  });
  it("no bot is offered <sub-bot> or <remove-sub-bot>, nor the hand-off and progress files that went with them", () => {
    for (const engine of ["claude", "codex", "agy"] as const) {
      for (const profile of [manager, chat, { ...manager, role: "main" as const, id: MAIN_BOT_ID }]) {
        const system = engine === "claude" ? desktopPrompts(botPrompts({ profile, parentName: "botling" }), profile, engine, false).system : desktop(profile, engine);
        expect(system, `${engine}/${profile.name}`).not.toContain("<sub-bot");
        expect(system, `${engine}/${profile.name}`).not.toContain("<remove-sub-bot");
        expect(system, `${engine}/${profile.name}`).not.toContain("handoff.md and progress.md");
      }
    }
  });
  it("a child chat knows its project bot and its own files, and is not told it works for the main bot", () => {
    const system = desktopPrompts(botPrompts({ profile: chat, parentName: "botling" }), chat).system;
    expect(system).toContain("child chat");
    expect(system).toContain('"botling"');
    expect(system).not.toContain(RELAY_PREFIX.trim());
    expect(system).toContain(`.bot/sub-bots/${CHAT}/routines.cron`);
  });
});
