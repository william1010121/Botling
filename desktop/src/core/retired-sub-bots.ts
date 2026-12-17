// Sub bots were removed on 2026-12-18 (the user: 「sub bot 感覺可以拿掉了」). Their projects.json rows stay; at start each
// traditional one (a `parent` with no `tab`, not a /discuss room, not a plugin's chat) is marked `retired` and is never
// attached again. Once, its chat and notes are copied to `<project>/.bot/artifacts/retired-sub-bots/<name>/` with an
// INDEX.md; nothing is moved or deleted. Removing the `retired` key (or running an older build) brings it back.
// docs/migrations.md "Retired sub bots" has the rows' keys and the way back.
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./durable/atomic";
import { readJSON } from "./store/bot-store";
import { isProjectRecord, swiftDateISO, type ChatRecord, type ProjectRecord } from "./store/records";
import { Layout, projectProfile } from "./store/workspace";
import { guardedDirectory, handoffFolder, PLAIN_ID, progressStatus } from "./sub-bot-files";

/** The day sub bots were removed: the value of a retired row's `retired` key. */
export const RETIRED_ON = "2026-12-18";
/** Under the project folder: where each retired sub bot's copy goes. */
export const RETIRED_EXPORT_DIR = ".bot/artifacts/retired-sub-bots";

/** The keys of a projects.json row this file reads; a key of the wrong type reads as absent. */
const SubBotRow = z.object({
  id: z.string(),
  name: z.string(),
  folder: z.string(),
  parent: z.string().min(1).optional().catch(undefined),
  tab: z.unknown().optional(),
  ephemeral: z.boolean().optional().catch(undefined),
  plugin: z.string().optional().catch(undefined),
  handoff: z.string().min(1).optional().catch(undefined),
  job: z.string().optional().catch(undefined),
  createdAt: z.number().optional().catch(undefined),
  retired: z.string().optional().catch(undefined),
  retiredExport: z.string().optional().catch(undefined),
});
type SubBotRow = z.infer<typeof SubBotRow>;

/** A sub bot as the removed feature made it: a child row that is not a tab's chat, a /discuss room or a plugin's chat. */
export function isTraditionalSubBot(row: SubBotRow): boolean {
  return !!row.parent && !row.tab && row.ephemeral !== true && row.plugin === undefined;
}

/** The chat lines kept for bot `id` (its store, read only). */
export type ChatReader = (id: string) => ChatRecord[];

export interface RetireReport { retired: number; exported: number; problems: string[] }

/**
 * Marks the traditional sub bot rows `retired` and copies each one out once (`retiredExport` records where). Run at start, before
 * the profiles are read. A row already marked and copied is left as it is, so a second run writes nothing; a copy cut short is
 * finished by the next run (a file already there is never written again). projects.json is rewritten once, only when a row changed.
 */
export function retireSubBots(root: string, readChat: ChatReader, log: (line: string) => void = () => {}): RetireReport {
  let rows: unknown;
  try { rows = readJSON(Layout.projectsFile(root)); } catch (error) { return { retired: 0, exported: 0, problems: [(error as Error).message] }; }
  if (!Array.isArray(rows)) return { retired: 0, exported: 0, problems: [] };
  const records = rows.filter(isProjectRecord).map((record) => ({ record, row: SubBotRow.parse(record) }));
  const subBots = records.filter(({ row }) => isTraditionalSubBot(row));
  const patches = new Map<string, Record<string, string>>();
  const report: RetireReport = { retired: 0, exported: 0, problems: [] };
  const names = exportNames(subBots.map(({ row }) => row));
  for (const { record, row } of subBots) {
    if (row.retiredExport !== undefined) continue;
    const patch: Record<string, string> = row.retired !== undefined ? {} : { retired: RETIRED_ON };
    if (row.retired === undefined) report.retired++;
    try {
      const parent = records.find(({ row: candidate }) => candidate.id === row.parent)?.row ?? null;
      const where = exportSubBot(root, record, row, parent, names.get(row.id)!, readChat);
      if (where) { patch.retiredExport = where; report.exported++; }
    } catch (error) {
      const line = `retired sub bot ${row.name} (${row.id}): not copied yet (${(error as Error).message})`;
      report.problems.push(line);
      log(line);
    }
    if (Object.keys(patch).length) patches.set(row.id, patch);
  }
  if (patches.size) {
    const next = rows.map((row: unknown) => {
      const patch = isProjectRecord(row) ? patches.get(row.id) : undefined;
      return patch ? { ...row as object, ...patch } : row;
    });
    writeFileAtomic(Layout.projectsFile(root), JSON.stringify(next));
  }
  return report;
}

/** Each sub bot's folder name: its name made safe for one path part; two of the same project with one name get their id's start. */
function exportNames(rows: SubBotRow[]): Map<string, string> {
  const safe = (name: string) => name.replace(/[/\\:\u0000-\u001f]/g, "_").replace(/^[.\s]+/, "").trim().slice(0, 80) || "sub bot";
  const byFolder = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const counts = byFolder.get(row.folder) ?? new Map<string, number>();
    byFolder.set(row.folder, counts);
    const key = safe(row.name).toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Map(rows.map((row) => {
    const name = safe(row.name);
    return [row.id, (byFolder.get(row.folder)!.get(name.toLowerCase()) ?? 0) > 1 ? `${name} (${row.id.slice(0, 8)})` : name];
  }));
}

/** The most of one file that is copied (a bigger one is left where it is). */
const MAX_COPY_BYTES = 4 * 1024 * 1024;

/**
 * A real file that is not a link, read through one descriptor (CS-17, as retired-pipelines.ts): an absent one, a folder, a link,
 * one swapped between the look and the open, or one over MAX_COPY_BYTES reads as null.
 */
function plainFile(path: string): string | null {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before?.isFile() || before.size > MAX_COPY_BYTES) return null;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const now = fstatSync(fd);
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino || now.size > MAX_COPY_BYTES) return null;
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** Writes `text` to a new file: one already there (or a link in its place) is left alone. True when this call wrote it. */
function writeNew(path: string, text: string): boolean {
  try { writeFileSync(path, text, { flag: "wx" }); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
}

/**
 * One sub bot's copy: chat.md, its notes, its progress file and its routines, and INDEX.md last (so a copy cut short has none and
 * is finished next time). Its artifacts and archive are only linked from INDEX.md. The folder relative to the project, or null
 * when its project folder is not there now (tried again at the next start).
 */
function exportSubBot(root: string, record: ProjectRecord, row: SubBotRow, parent: SubBotRow | null, name: string, readChat: ChatReader): string | null {
  if (!PLAIN_ID.test(row.id)) throw new Error("its id is not a plain name");
  const profile = projectProfile(root, record);
  if (profile.problem) return null;
  const project = realpathSync.native(profile.folder);
  const target = join(project, RETIRED_EXPORT_DIR, name);
  // Made when absent, then checked: a link, a file or a race in its place is refused here.
  if (guardedDirectory(target, target) === "absent") mkdirSync(target, { recursive: true });
  if (guardedDirectory(target, target) !== "present") throw new Error(`${target} is a link or not a folder`);

  const own = join(project, ".bot", "sub-bots", row.id);
  const ownSafe = guardedDirectory(own, own);
  const token = row.handoff ?? row.id;
  const progressDir = handoffFolder(project, token);
  const progressSafe = guardedDirectory(progressDir, progressDir) === "present";
  const sources: [string, string | null][] = [
    ["memory.md", ownSafe === "present" ? join(own, "memory.md") : null],
    ["note.md", ownSafe === "present" ? join(own, "note.md") : null],
    ["routines.cron", ownSafe === "present" ? join(own, "routines.cron") : null],
    ["scheduled-routines.json", ownSafe === "present" ? join(own, "scheduled-routines.json") : null],
    ["progress.md", progressSafe ? join(progressDir, "progress.md") : null],
  ];
  const copied: string[] = [];
  let progress: string | null = null;
  for (const [file, from] of sources) {
    const text = from ? plainFile(from) : null;
    if (text === null) continue;
    writeNew(join(target, file), text);
    copied.push(file);
    if (file === "progress.md") progress = progressStatus(text);
  }

  const chat = readChat(row.id).filter((line) => line.role === "user" || line.role === "bot" || line.role === "relay");
  writeNew(join(target, "chat.md"), chatMarkdown(row.name, chat));

  const linkTo = (path: string) => relative(target, path).split("\\").join("/");
  const links = ownSafe === "present"
    ? (["artifacts", "archive"] as const)
      .filter((sub) => lstatSync(join(own, sub), { throwIfNoEntry: false })?.isDirectory())
      .map((sub) => `- [${sub}/](${encodeURI(linkTo(join(own, sub)))}/) (not copied)`)
    : [];
  const working = progress !== null && !progress.startsWith("done");
  const index = [
    `# ${row.name} (retired sub bot)`,
    "",
    `Sub bots were removed from Botling on ${RETIRED_ON}. This is a copy of what this one had; its own files are still where they were.`,
    "",
    `- Project bot: ${parent?.name ?? "(gone)"}`,
    `- Id: ${row.id}`,
    ...(row.job ? [`- Its job: ${row.job.replace(/\s+/g, " ").slice(0, 300)}`] : []),
    ...(row.createdAt !== undefined && Number.isFinite(row.createdAt) ? [`- Made: ${new Date(row.createdAt).toISOString()}`] : []),
    ...(progress !== null ? [`- Progress status: ${progress}${working ? " (still marked as in progress when sub bots were removed; it was not finished)" : ""}`] : []),
    ...(copied.includes("routines.cron") || copied.includes("scheduled-routines.json") ? ["- It had routines (copied here); they no longer run."] : []),
    "",
    "## Files here",
    "",
    `- [chat.md](chat.md): its chat (${chat.length} lines)`,
    ...copied.map((file) => `- [${file}](${file})`),
    ...(links.length ? ["", "## Left where they are", "", ...links] : []),
    "",
  ].join("\n");
  writeNew(join(target, "INDEX.md"), index);
  return `${RETIRED_EXPORT_DIR}/${name}`;
}

/** The chat as Markdown: who spoke, when, and what was said. */
function chatMarkdown(name: string, lines: ChatRecord[]): string {
  const who = (role: string) => (role === "user" ? "You" : role === "relay" ? "Relayed" : name);
  const date = (line: ChatRecord) => { try { return swiftDateISO(line.date); } catch { return "?"; } };
  return [`# Chat: ${name}`, "", ...lines.flatMap((line) => [`## ${who(line.role)} · ${date(line)}`, "", line.text, ""])].join("\n");
}
