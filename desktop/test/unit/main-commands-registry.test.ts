// The real command table (src/main/commands/registry.ts) built on a fake context: it answers exactly the commands
// the contract calls local (MAIN_COMMANDS), and the moved handlers still refuse what they refused in main.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAIN_COMMANDS } from "../../src/contract";
import type { MainCommandContext } from "../../src/main/commands/context";
import { createMainCommandTable } from "../../src/main/commands/registry";

vi.mock("electron", () => ({
  app: { isPackaged: true, getFileIcon: vi.fn() },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openExternal: vi.fn(async () => {}), openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() },
  clipboard: { writeText: vi.fn() },
  nativeImage: { createFromDataURL: vi.fn() },
  Menu: { buildFromTemplate: vi.fn() },
  WebContentsView: class {},
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));

const sender = { id: 7, isDestroyed: () => false } as never;
const BOT = "bot-1";

function context(over: Partial<Record<keyof MainCommandContext, unknown>> = {}) {
  const calls: Array<{ type: string }> = [];
  const answers: Record<string, unknown> = {};
  const core = { call: vi.fn(async (cmd: { type: string }) => { calls.push(cmd); return answers[cmd.type]; }), request: vi.fn() };
  const ctx = {
    core, note: vi.fn(), openedResults: [] as string[], openedReleases: [] as string[], storageDrags: [] as string[], linkDrags: [] as string[],
    browserFor: () => null, addPage: vi.fn((html: string, panel?: boolean) => `botling-card://page/${panel ? "panel" : "tile"}-${html.length}`),
    markdownStyles: () => ({ chatCSS: "", katexCSS: "" }), reportTheme: () => "dark", appDark: () => true,
    updater: { check: vi.fn(async () => ({ newer: null })), download: vi.fn(), releasePage: vi.fn((): string | null => null) },
    announce: vi.fn((view: unknown) => view), withInstallRequest: <T>(action: () => Promise<T>) => action(), restartWithContinuation: vi.fn(async () => {}),
    ...over,
  };
  return { ctx: ctx as unknown as MainCommandContext, raw: ctx, core, calls, answers, table: createMainCommandTable(ctx as unknown as MainCommandContext) };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe("the local command table", () => {
  it("answers exactly the commands the contract says main handles itself", () => {
    expect(context().table.types().sort()).toEqual([...MAIN_COMMANDS].sort());
  });

  it("refuses a type that is not local, including names that exist on every object", async () => {
    const { table } = context();
    for (const type of ["settings.get", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(table.has(type), type).toBe(false);
      await expect(table.run({ type } as never, sender)).rejects.toThrow(`main does not handle ${type}`);
    }
  });
});

describe("links: what a press may open", () => {
  it("a report press that is not the user's own is refused before the core is asked", async () => {
    const { table, core } = context();
    const cmd = { type: "link.open", botId: BOT, url: "/tmp/report.html", source: "component", report: true } as never;
    await expect(table.run(cmd, sender)).rejects.toMatchObject({ code: "not_found", message: expect.stringContaining("your own press") });
    expect(core.call).not.toHaveBeenCalled();
  });

  it("a link the chat does not hold is refused and nothing is opened", async () => {
    const { table, answers, raw } = context();
    answers["link.authorize"] = { linked: false, result: false };
    const cmd = { type: "link.open", botId: BOT, url: "https://example.com/x", source: "component" } as never;
    await expect(table.run(cmd, sender)).rejects.toMatchObject({ code: "not_found", message: "That link is not in this chat." });
    expect(raw.openedResults).toEqual([]);
  });

  it("a result link that is not one of the bot's results is refused", async () => {
    const { table, answers, raw } = context();
    answers["link.authorize"] = { linked: false, result: false };
    await expect(table.run({ type: "result.open", botId: BOT, url: "/tmp/a.html" } as never, sender)).rejects.toMatchObject({ code: "not_found" });
    expect(raw.openedResults).toEqual([]);
  });
});

describe("files: what a Storage row may do", () => {
  it.each(["storage.open", "storage.drag"])("%s of a row the core does not list is refused", async (type) => {
    const { table, answers, raw } = context();
    answers["storage.list"] = { items: [{ id: "other", path: "/tmp/other", missing: false }] };
    await expect(table.run({ type, botId: BOT, id: "row-1" } as never, sender)).rejects.toMatchObject({ code: "not_found", message: "That file is no longer in Storage." });
    expect(raw.openedResults).toEqual([]);
    expect(raw.storageDrags).toEqual([]);
  });

  it("a row whose file is missing is refused", async () => {
    const { table, answers } = context();
    answers["storage.list"] = { items: [{ id: "row-1", path: "/tmp/definitely-not-here-f3", missing: true }] };
    await expect(table.run({ type: "storage.drag", botId: BOT, id: "row-1" } as never, sender)).rejects.toMatchObject({ code: "not_found" });
  });

  it("storage.add keeps only absolute paths of files that exist (none: no core call)", async () => {
    const { table, core } = context();
    await expect(table.run({ type: "storage.add", botId: BOT, paths: ["relative.txt", "/tmp/definitely-not-here-f3"], urls: [] } as never, sender)).resolves.toEqual({ added: 0 });
    expect(core.call).not.toHaveBeenCalled();
  });
});

describe("app: updates and component pages", () => {
  it("updates.open with no newer release is refused; with one it records the page and opens nothing when external opens are off", async () => {
    vi.stubEnv("BOTLING_NO_EXTERNAL", "1");
    const { table, raw } = context();
    await expect(table.run({ type: "updates.open" } as never, sender)).rejects.toMatchObject({ code: "not_found" });
    raw.updater.releasePage.mockReturnValue("https://example.com/release");
    await expect(table.run({ type: "updates.open" } as never, sender)).resolves.toEqual({ opened: true });
    expect(raw.openedReleases).toEqual(["https://example.com/release"]);
  });

  it("updates.stage refuses when there is no newer release, without downloading", async () => {
    const { table, raw } = context();
    await expect(table.run({ type: "updates.stage" } as never, sender)).rejects.toThrow("There is no newer release to download");
    expect(raw.updater.download).not.toHaveBeenCalled();
  });

  it("updates.check announces what the updater found; card.page serves the page it was given", async () => {
    const { table, raw } = context();
    await table.run({ type: "updates.check", manual: true } as never, sender);
    expect(raw.updater.check).toHaveBeenCalledWith(true);
    expect(raw.announce).toHaveBeenCalledWith({ newer: null });
    await expect(table.run({ type: "card.page", html: "<p>x</p>", panel: true } as never, sender)).resolves.toEqual({ url: "botling-card://page/panel-8" });
    await expect(table.run({ type: "card.page", html: "<p>x</p>" } as never, sender)).resolves.toEqual({ url: "botling-card://page/tile-8" });
  });
});
