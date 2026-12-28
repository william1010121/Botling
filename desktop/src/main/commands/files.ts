// Commands that take files or folders: the + button's picker, "Add project", the Storage tab, and file drags out of
// the chat. Code moved verbatim from main.ts (behavior unchanged); `ctx` is what main.ts hands over.
import { existsSync, statSync } from "node:fs";
import { normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, nativeImage, type WebContents } from "electron";
import { attachmentFile } from "../../contract/attachment-url";
import { reportPreviewURL } from "../report-preview";
import { linkDragTarget } from "../link-drag";
import type { CommandHandlers, MainCommandContext } from "./context";
import type { LinkOps } from "./links";

/** A plain 16×16 document glyph for a drag when the system has no icon for the file. */
const DRAG_ICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAJklEQVR4nGNgoCY4ceLcf2IwXgNsbFye4cOjBowaMFIMoCgzkQMAtlQwzK1akYkAAAAASUVORK5CYII=";

export function fileCommands(ctx: MainCommandContext, links: Pick<LinkOps, "openLink" | "markdownPreview">): CommandHandlers {
  const { core, openedResults, storageDrags, linkDrags } = ctx;
  const { openLink, markdownPreview } = links;

  /**
   * The + button's picker: main's own dialog, so the paths that reach the core are ones you chose
   * (a page never names a path). Tests (unpackaged only) answer it with BOTLING_TEST_PICK, a JSON list.
   */
  async function pickFiles(botId: string, sender: WebContents): Promise<unknown> {
    let paths: string[];
    if (!app.isPackaged && process.env.BOTLING_TEST_PICK) {
      paths = JSON.parse(process.env.BOTLING_TEST_PICK) as string[];
    } else {
      const owner = BrowserWindow.fromWebContents(sender);
      const options: Electron.OpenDialogOptions = { properties: ["openFile", "multiSelections"], buttonLabel: "Add" };
      const answer = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (answer.canceled) return { files: [] };
      paths = answer.filePaths;
    }
    if (!paths.length) return { files: [] };
    await ctx.preparePictures(paths.slice(0, 50));
    return core.call({ type: "files.add", botId, paths: paths.slice(0, 50) });
  }

  /**
   * The Storage tab's files dropped in (from Finder: their paths; from the chat: a file: link or a chat attachment of this bot):
   * only files that are there are remembered, by path (references, nothing copied; core/storage.ts). A folder is left out.
   */
  async function storageAdd(botId: string, paths: string[], urls: string[]): Promise<{ added: number }> {
    const named = [...paths, ...urls.map((url) => {
      const link = attachmentFile(url, botId) ?? url;
      try { return link.startsWith("file:") ? fileURLToPath(link) : ""; } catch { return ""; }
    })];
    const files = [...new Set(named.filter((path) => {
      if (!path.startsWith("/")) return false;
      try { return statSync(path).isFile(); } catch { return false; }
    }).map((path) => normalize(path)))].slice(0, 50);
    if (!files.length) return { added: 0 };
    return core.call({ type: "storage.add", botId, paths: files, urls: [] });
  }

  /** The Storage tab's "Add files": main's own picker (as the + button's); tests (unpackaged only) answer with BOTLING_TEST_PICK. */
  async function storagePick(botId: string, sender: WebContents): Promise<{ added: number }> {
    let paths: string[];
    if (!app.isPackaged && process.env.BOTLING_TEST_PICK) {
      paths = JSON.parse(process.env.BOTLING_TEST_PICK) as string[];
    } else {
      const owner = BrowserWindow.fromWebContents(sender);
      const options: Electron.OpenDialogOptions = { properties: ["openFile", "multiSelections"], buttonLabel: "Add" };
      const answer = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
      if (answer.canceled) return { added: 0 };
      paths = answer.filePaths;
    }
    return storageAdd(botId, paths, []);
  }

  /** A Storage row's file, as the core lists it for that bot now (a page cannot name another path); missing: not_found. */
  async function storageFile(botId: string, id: string): Promise<string> {
    const { items } = await core.call({ type: "storage.list", botId });
    const item = items.find((candidate) => candidate.id === id);
    if (!item) throw Object.assign(new Error("That file is no longer in Storage."), { code: "not_found" });
    if (item.missing || !existsSync(item.path)) throw Object.assign(new Error("That file is not there any more (moved or deleted)."), { code: "not_found" });
    return item.path;
  }

  /**
   * Opens a Storage row: a page or Markdown file in the app's report preview (from the preview origin when it is in an
   * artifacts folder, a Markdown file elsewhere drawn once as a page), anything else (PDF, pictures, documents) with its
   * app, as a chat result opens; `reveal`: shown in Finder.
   */
  async function storageOpen(botId: string, id: string, reveal: boolean): Promise<{ opened: boolean; previewURL?: string }> {
    const path = await storageFile(botId, id);
    if (reveal) return openLink(path, true);
    if (/\.(md|markdown)$/i.test(path)) return markdownPreview(path);
    if (/\.html?$/i.test(path)) {
      try { const previewURL = reportPreviewURL(path); openedResults.push(path); return { opened: true, previewURL }; } catch { /* not in an artifacts folder: its app */ }
    }
    return openLink(path);
  }

  /**
   * A Storage row's drag began in the app page: an OS-level file drag of that file (webContents.startDrag), so it can be
   * dropped anywhere a file can: a web page's file input or drop zone in the Browser pane (its own WebContentsView) gets
   * it as a real upload, and Finder or another app gets the file too.
   */
  async function storageDrag(botId: string, id: string, sender: WebContents): Promise<{ started: boolean }> {
    const path = await storageFile(botId, id);
    return startFileDrag(path, sender, storageDrags);
  }
  /**
   * A local file's link, file chip or picture dragged out of the chat: the same OS file drag as a Storage row, so a web page
   * in the Browser pane takes it as an upload (and Finder as the file). Only a file that is there, and only one a line of
   * this chat links or attaches (the core's link.authorize, as a click on it): the page cannot ask for any path it likes.
   */
  async function linkDrag(botId: string, url: string, sender: WebContents): Promise<{ started: boolean }> {
    const target = linkDragTarget(url, botId, (path) => statSync(path).isFile());
    if (!target) throw Object.assign(new Error("That file is not there."), { code: "not_found" });
    const access = await core.call({ type: "link.authorize", source: "user", botId, url: target.link });
    if (!access.linked) throw Object.assign(new Error("That link is not in this chat."), { code: "not_found" });
    // startDrag drags from the sender's window (macOS: its content view), so the shell's own contents serve the native chat too.
    return startFileDrag(target.path, sender, linkDrags);
  }
  /** An OS-level file drag of `path` from `sender` (webContents.startDrag), with the file's icon when the system has one. */
  async function startFileDrag(path: string, sender: WebContents, record: string[]): Promise<{ started: boolean }> {
    let icon: Electron.NativeImage | null = null;
    try { icon = await Promise.race([app.getFileIcon(path, { size: "normal" }), new Promise<null>((done) => setTimeout(() => done(null), 150))]); } catch { icon = null; }
    if (!icon || icon.isEmpty()) icon = nativeImage.createFromDataURL(DRAG_ICON);
    if (sender.isDestroyed()) return { started: false };
    record.push(path);
    sender.startDrag({ file: path, icon });
  return { started: true };
}

/**
 * "Add project": main's folder picker (1.x's NSOpenPanel, "Add as project"), then the core makes it a
 * project (or finds the one it already is). Tests (unpackaged only) answer with BOTLING_TEST_PICK_FOLDER.
 */
async function pickProject(sender: WebContents): Promise<unknown> {
  let folder: string | undefined;
  if (!app.isPackaged && process.env.BOTLING_TEST_PICK_FOLDER !== undefined) {
    folder = process.env.BOTLING_TEST_PICK_FOLDER || undefined;
  } else {
    const owner = BrowserWindow.fromWebContents(sender);
    const options: Electron.OpenDialogOptions = {
      properties: ["openDirectory", "createDirectory"], buttonLabel: "Add as project",
      message: "Pick a project folder; Botling will give it a manager.",
    };
    const answer = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    folder = answer.canceled ? undefined : answer.filePaths[0];
  }
  if (!folder) return { botId: null, added: false };
  return core.call({ type: "projects.add", folder });
}

  return {
    "files.pick": (cmd, sender) => pickFiles(cmd.botId, sender),
    "storage.add": (cmd) => storageAdd(cmd.botId, cmd.paths, cmd.urls),
    "storage.pick": (cmd, sender) => storagePick(cmd.botId, sender),
    "storage.open": (cmd) => storageOpen(cmd.botId, cmd.id, cmd.reveal === true),
    "storage.drag": (cmd, sender) => storageDrag(cmd.botId, cmd.id, sender),
    "link.drag": (cmd, sender) => linkDrag(cmd.botId, cmd.url, sender),
    "projects.pick": (_cmd, sender) => pickProject(sender),
  };
}
