// The desktop extension is injected into Core v5. Only this process opens the Note database.
import { lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { createHash } from "node:crypto";
import { NoteWatcher } from "../../core/bot-note";
import { appTools } from "../../core/app-tools/registry";
import { ASSET_MAX, importAssetBytes, linkedPictures, noteAssetsDir } from "../../core/note-assets";
import { isNoteTool, NOTE_READ_TOOLS, NoteFileMode, NoteService, runNoteTool, type NoteToolName } from "../../core/note-tools";
import { NoteAssetParams, NoteLocalizeParams, NoteModeParams, NoteOutlineParams, NoteRefsParams, NoteWriteParams } from "../../core/plugins/request-params";
import { NoteConflict } from "../../core/note-tree";
import { openInside } from "../v5-adapter/plugin-compat";
import { NOTE_ASSET_NAME, NOTE_BOT_ID, NOTE_PLUGIN, type NoteEvent } from "../../contract/pilot-note";

export interface NoteRuntimeOptions {
  stateDir: string;
  bots(): { id: string; name: string; parentId?: string | null }[];
  changed(event: NoteEvent): void;
  reject?(message: string, current?: unknown): never;
}

type EngineRole = "coordinator" | "worker";
interface NoteMcpTool {
  description: string;
  inputSchema: ReturnType<typeof appTools>[number]["inputSchema"];
  roles: EngineRole[];
  invoke(input: unknown, context: { projectId: string; role: EngineRole }, live?: () => boolean): unknown;
}

const readonlyTools: ReadonlySet<string> = new Set(NOTE_READ_TOOLS);

function privateFolder(path: string, create = false): void {
  if (create) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error("Note storage must be a private directory.");
  }
}

function regularIfPresent(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.())) {
    throw new Error("Invalid file in Note storage.");
  }
}

function openNoteStorage(state: string, id: string): string {
  if (!NOTE_BOT_ID.test(id)) throw new Error("Invalid Note bot ID.");
  privateFolder(state);
  privateFolder(join(state, "notes"), true);
  const dir = join(state, "notes", id);
  privateFolder(dir, true);
  for (const file of ["note.md", "note.db", "note.db-wal", "note.db-shm", "note.db-journal"]) {
    regularIfPresent(join(dir, file));
  }
  const assets = join(dir, "note-assets");
  if (lstatSync(assets, { throwIfNoEntry: false })) privateFolder(assets);
  return join(dir, "note.md");
}

function pictureName(ref: string): string | null {
  const match = /^(?:\.\/)?note-assets\/(.+)$/.exec(ref);
  return match && NOTE_ASSET_NAME.test(match[1]!) ? match[1]! : null;
}

function assetName(file: string, ref: string): string | null {
  const name = pictureName(ref);
  if (!name) return null;
  const info = lstatSync(join(noteAssetsDir(file), name), { throwIfNoEntry: false });
  return info?.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && info.size <= ASSET_MAX ? name : null;
}

export function desktopNotes({ stateDir, bots, changed, reject }: NoteRuntimeOptions) {
  const watcher = new NoteWatcher((botId, mtime) => changed({ botId, mtime }));
  const idsByFile = new Map<string, string>();
  const service = new NoteService({ conflict: (file, kept, reason) => {
    const botId = idsByFile.get(file);
    if (botId) changed({ botId, file: kept, reason });
  } });
  const fileFor = (id: string) => {
    const file = openNoteStorage(stateDir, id);
    idsByFile.set(file, id);
    return file;
  };
  const remember = (botId: string, file: string, mtime: number, saved = false) => {
    watcher.watch(botId, file, mtime);
    if (saved) changed({ botId, mtime });
  };

  const tools = new Map<string, NoteMcpTool>();
  for (const { name, description, inputSchema } of appTools("codex")) {
    if (!isNoteTool(name)) continue;
    const readOnly = readonlyTools.has(name);
    tools.set(name, {
      description, inputSchema, roles: readOnly ? ["coordinator", "worker"] : ["coordinator"],
      invoke(input, { projectId, role }, live) {
        if (!live?.() || (!readOnly && role !== "coordinator")) throw new Error("Note tool unavailable.");
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid Note arguments.");
        try {
          return engineCall(name, input as Record<string, unknown>, projectId, role, readOnly);
        } catch (error) {
          if (reject && error instanceof NoteConflict) reject(error.message, error.current);
          if (reject && error instanceof NoteFileMode) reject(error.message);
          throw error;
        }
      },
    });
  }

  function engineCall(name: NoteToolName, input: Record<string, unknown>, id: string,
    role: EngineRole, readOnly: boolean) {
    const rows = bots();
    const bot = rows.find((row) => row.id === id);
    if (!bot) throw new Error("Note tool unavailable.");
    const group = bot.parentId ?? id;
    const targets = rows.filter((row) => (row.parentId ?? row.id) === group);
    // Resolve only eligible bots inside the current project. Never accept a path from an MCP caller.
    const file = fileFor(id);
    const before = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    const result = runNoteTool(name, input, { botId: id, caller: role, service, bots: () => targets.map((row) => ({
      id: row.id, name: row.name, folder: group,
      get note() { return fileFor(row.id); },
    })) });
    if (!readOnly) {
      const after = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      if (after !== undefined) remember(id, file, after, after !== before);
    }
    return result;
  }

  function call(id: string, method: string, input: unknown) {
    // This is a desktop-only capability. The desktop's program dispatcher binds it to botling.note.
    const file = fileFor(id);
    const args = { ...(input as object), plugin: NOTE_PLUGIN, bot: id };
    if (method === "read") {
      const note = service.read(file, id);
      remember(id, file, note.mtime);
      return { text: note.text, mtime: note.mtime };
    }
    if (method === "write") {
      const { text, base } = NoteWriteParams.parse(args);
      const result = service.write(file, text, base, id);
      remember(id, file, result.mtime, result.saved);
      return result;
    }
    if (method === "outline") return service.note(file, id).outlineLines(NoteOutlineParams.parse(args).text);
    if (method === "mode") {
      const { mode } = NoteModeParams.parse(args);
      const result = service.mode(file, mode, id);
      if (mode) remember(id, file, statSync(file).mtimeMs, true);
      return result;
    }
    if (method === "importAsset") {
      const picture = NoteAssetParams.parse(args);
      if (!("data" in picture)) throw new Error("Note asset bytes are required.");
      const bytes = Buffer.from(picture.data, "base64");
      // The existing importer deduplicates by hash. Refuse a non-regular entry even on that fast path.
      const extension = extname(picture.name).toLowerCase().replace(/^\.jpeg$/, ".jpg");
      const name = createHash("sha256").update(bytes).digest("hex").slice(0, 32) + extension;
      if (!NOTE_ASSET_NAME.test(name)) throw new Error("Unsupported Note image type.");
      privateFolder(noteAssetsDir(file), true);
      regularIfPresent(join(noteAssetsDir(file), name));
      return { ref: importAssetBytes(file, bytes, picture.name) };
    }
    if (method === "assetUrls") {
      return NoteRefsParams.parse(args).refs.filter((ref) => assetName(file, ref) !== null);
    }
    if (method === "localizeImages") {
      // Workspace links are deliberately left as links. The v5 adapter only imports explicit image bytes.
      const { base } = NoteLocalizeParams.parse(args);
      const { text, mtime } = service.read(file, id);
      const saved = base === undefined || base === mtime;
      const failed = saved ? linkedPictures(text).map((from) => ({
        from, error: "Add this picture to the Note by pasting or dropping it.",
      })) : [];
      return { saved, text, mtime, copied: [], missing: [], failed };
    }
    throw new Error("Unknown Note method.");
  }

  return {
    tools, call,
    asset(id: string, name: string) {
      if (!NOTE_ASSET_NAME.test(name)) return null;
      try {
        const file = fileFor(id);
        regularIfPresent(join(dirname(file), "note-assets", name));
        const opened = openInside(dirname(file), ["note-assets", name], ASSET_MAX);
        return opened.ok ? opened.bytes : null;
      } catch { return null; }
    },
    close() { watcher.close(); service.close(); idsByFile.clear(); },
  };
}
