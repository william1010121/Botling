// The real command table (src/main/commands/registry.ts) built on a fake context: it answers exactly the commands
// the contract calls local (MAIN_COMMANDS), and the moved handlers still refuse what they refused in main.ts.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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

function context() {
  const calls: Array<{ type: string }> = [];
  const answers: Record<string, unknown> = {};
  const core = { call: vi.fn(async (cmd: { type: string }) => { calls.push(cmd); return answers[cmd.type]; }), request: vi.fn(async (_cmd?: unknown, _id?: unknown, _via?: unknown) => ({ ok: true, result: { via: true } })) };
  const ctx = {
    core, note: vi.fn(), preparePictures: vi.fn(async () => {}), openedResults: [] as string[], openedReleases: [] as string[], storageDrags: [] as string[], linkDrags: [] as string[],
    browserFor: () => null, addPage: vi.fn((html: string, panel?: boolean) => `botling-card://page/${panel ? "panel" : "tile"}-${html.length}`),
    markdownStyles: () => ({ chatCSS: "", katexCSS: "" }), reportTheme: () => "dark", appDark: () => true,
    updater: { check: vi.fn(async () => ({ newer: null })), download: vi.fn(), releasePage: vi.fn((): string | null => null) },
    oldServer: { view: vi.fn(() => null), restart: vi.fn(async () => {}) },
    announce: vi.fn((view: unknown) => view), withInstallRequest: <T>(action: () => Promise<T>) => action(), restartWithContinuation: vi.fn(async () => {}),
  };
  return { ctx: ctx as never, raw: ctx, core, calls, answers, table: createMainCommandTable(ctx as never) };
}

const scratch: string[] = [];
const scratchFile = (name: string) => {
  const folder = mkdtempSync(join(tmpdir(), "main-commands-"));
  scratch.push(folder);
  const file = join(folder, name);
  writeFileSync(file, "x");
  return file;
};
afterEach(() => { vi.unstubAllEnvs(); for (const folder of scratch.splice(0)) rmSync(folder, { recursive: true, force: true }); });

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
    const file = scratchFile("a.html");
    await expect(table.run({ type: "result.open", botId: BOT, url: file } as never, sender)).rejects.toMatchObject({
      code: "not_found", message: "That link is not one of this bot's results.",
    });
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

  it("storage.add keeps only absolute paths of files that exist: not a relative path, a folder or a missing file (none: no core call)", async () => {
    const { table, core } = context();
    const file = scratchFile("a.txt");
    const paths = [relative(process.cwd(), file), join(file, ".."), "/tmp/definitely-not-here-f3"];
    await expect(table.run({ type: "storage.add", botId: BOT, paths, urls: [] } as never, sender)).resolves.toEqual({ added: 0 });
    expect(core.call).not.toHaveBeenCalled();
  });

  it("storage.add passes a real absolute file to the core", async () => {
    const { table, calls, answers } = context();
    const file = scratchFile("a.txt");
    answers["storage.add"] = { added: 1 };
    await expect(table.run({ type: "storage.add", botId: BOT, paths: [file], urls: [] } as never, sender)).resolves.toEqual({ added: 1 });
    expect(calls).toEqual([{ type: "storage.add", botId: BOT, paths: [file], urls: [] }]);
  });

  it("link.drag of a file the chat does not link is refused before any drag starts", async () => {
    const { table, answers, raw } = context();
    const file = scratchFile("a.txt");
    answers["link.authorize"] = { linked: false };
    await expect(table.run({ type: "link.drag", botId: BOT, url: file } as never, sender)).rejects.toMatchObject({ code: "not_found", message: "That link is not in this chat." });
    expect(raw.linkDrags).toEqual([]);
  });

  it("link.drag of a path that is not a file is refused without asking the core", async () => {
    const { table, core } = context();
    await expect(table.run({ type: "link.drag", botId: BOT, url: "/tmp/definitely-not-here-f3" } as never, sender)).rejects.toMatchObject({ code: "not_found", message: "That file is not there." });
    expect(core.call).not.toHaveBeenCalled();
  });
});

describe("capture: a page cannot supply its own picture", () => {
  const forged = "FORGED";
  it("component.report and chat.feedback reach the core without the page's screenshot", async () => {
    const { table, calls } = context();
    await table.run({ type: "component.report", botId: BOT, name: "card", text: "t", images: [], rect: null, problem: false, screenshot: forged } as never, sender);
    await table.run({ type: "chat.feedback", botId: BOT, messageId: "m1", text: "t", images: [], rect: null, screenshot: forged } as never, sender);
    expect(calls.map((call) => call.type)).toEqual(["component.report", "chat.feedback"]);
    for (const call of calls) expect(call, call.type).not.toHaveProperty("screenshot");
  });

  it("plugins.noteSnapshot drops the page's picture, with or without a plugin attribution", async () => {
    const { table, calls, core } = context();
    const cmd = { type: "plugins.noteSnapshot", name: "botling.note", botId: BOT, rect: { x: 0, y: 0, width: 10, height: 10 }, picture: { base64: forged, name: "card.png" } };
    await table.run(cmd as never, sender);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("picture");
    await table.run(cmd as never, sender, { plugin: "botling.note" });
    const [sentCmd, id, via] = core.request.mock.calls[0]!;
    expect(sentCmd).not.toHaveProperty("picture");
    expect([id, via]).toEqual([undefined, { plugin: "botling.note" }]);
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

  it("updates.restart with service restarts the older service, not into a release", async () => {
    const { table, raw } = context();
    await expect(table.run({ type: "updates.restart", service: true } as never, sender)).resolves.toEqual({ restarting: true });
    expect(raw.oldServer.restart).toHaveBeenCalledTimes(1);
    expect(raw.restartWithContinuation).not.toHaveBeenCalled();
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

describe("the + button's picker", () => {
  it("has the model's copies made before the core hears of the files", async () => {
    const { dialog } = await import("electron");
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: ["/pictures/big.png"] } as never);
    const { table, raw, core } = context();
    const order: string[] = [];
    let made!: () => void;
    raw.preparePictures.mockImplementationOnce(((paths: string[]) => { order.push(`prepare ${paths.join()}`); return new Promise<void>((resolve) => { made = resolve; }); }) as never);
    core.call.mockImplementationOnce(async (cmd: { type: string }) => { order.push(cmd.type); return undefined; });
    const picked = table.run({ type: "files.pick", botId: BOT } as never, sender);
    await vi.waitFor(() => expect(made).toBeTypeOf("function"));
    expect(core.call).not.toHaveBeenCalled();
    made();
    await picked;
    expect(order).toEqual(["prepare /pictures/big.png", "files.add"]);
  });
});
