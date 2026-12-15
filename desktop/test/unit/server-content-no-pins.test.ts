// The one-time move off kept copies at start (no-pins.ts; user decision 2026-12-15): rows move to their source files in
// one flushed command, the pin files and the 2.x line-media folders go only after it, nothing outside them is touched,
// and a second start (or one after a crash between the two) finishes the job without doing anything twice.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContentService, isSourceRow, lineMediaDir, pinsDir, removeCopies, sourceContentId, type ContentStore } from "../../src/server/content";
import { openServerStore, type Command, type ServerStore } from "../../src/server/store";
import { seedKeptCopies, type KeptCopies } from "../content-kept-copies";

let root: string;
let dataDir: string;
let media: string;
let store: ServerStore;
let kept: KeptCopies;
const services: ContentService[] = [];

const rows = (sql: string, ...params: Array<string | number>) => {
  const reader = store.openReader();
  try { return reader.prepare(sql).all(...params); } finally { reader.close(); }
};

function service(options: Partial<ConstructorParameters<typeof ContentService>[0]> = {}): ContentService {
  const made = new ContentService({ store, dataDir, serverId: store.meta("serverId")!, ...options });
  services.push(made);
  return made;
}

/** The store as the service sees it, noting what was on disk each time a command asked to be flushed (D75). */
function watchedStore(marks: Array<{ pins: number }>): ContentStore {
  return {
    submit: <T>(command: Command<T>) => store.submit<T>((db, context) => command(db, {
      ...context,
      durable: () => { marks.push({ pins: kept.pinFiles.filter((file) => existsSync(file)).length }); context.durable?.(); },
    })),
    openReader: () => store.openReader(),
  };
}

/** The source a line's file is now: its real path, or the path itself when it was deleted. */
const sourceOfLine = (line: KeptCopies["lines"][number]) => line.deleted ? line.file : realpathSync(line.file);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "botling-no-pins-"));
  dataDir = join(root, "data");
  media = join(root, "media");
  store = await openServerStore(dataDir);
  kept = await seedKeptCopies(store, dataDir, media, 12);
});

afterEach(async () => {
  for (const made of services.splice(0)) await made.close();
  await store.close();
  rmSync(root, { recursive: true, force: true });
});

describe("recovery at start moves off kept copies", () => {
  it("moves every row to its source in one flushed command, then removes the pins and line-media, and logs what was freed", async () => {
    const marks: Array<{ pins: number }> = [];
    const audits: string[] = [];
    const svc = service({ store: watchedStore(marks), audit: (text) => audits.push(text) });
    const recovered = await svc.recover();
    // 12 lines, lines 0 and 1 share one old row: 11 rows converted; the row no line names is gone.
    expect([recovered.converted, recovered.gone]).toEqual([11, 1]);
    // D75: one flush, made while every pin file was still there.
    expect(marks).toEqual([{ pins: kept.pinFiles.length }]);
    const freed = await recovered.removing;
    expect(freed).toMatchObject({ keptPins: 0, pinFiles: kept.pinFiles.length, lineMediaFolders: 2, lineMediaFiles: 2 });

    // Rows: every one is its source's (or gone); no pin, no chunk hashes, no alias.
    const content = rows("SELECT id, pin, path, state FROM content").map((row) => ({ id: String(row.id), pin: String(row.pin), path: String(row.path ?? ""), state: String(row.state) }));
    expect(content.every(isSourceRow)).toBe(true);
    expect(rows("SELECT count(*) AS n FROM content WHERE pin != 'path' OR chunkHashes IS NOT NULL OR statSig IS NOT NULL")[0]!.n).toBe(0);
    expect(rows("SELECT count(*) AS n FROM content_aliases")[0]!.n).toBe(0);
    expect(content.filter((row) => row.state === "gone").map((row) => row.id)).toEqual(kept.unnamed);
    for (const line of kept.lines) {
      const id = sourceContentId(sourceOfLine(line));
      expect(rows("SELECT id FROM content_names WHERE line = ?", line.line).map((row) => row.id), line.line).toEqual([id]);
      const refs = (seq: number) => rows("SELECT id FROM content_refs WHERE stream = ? AND seq = ?", kept.stream, seq).map((row) => row.id);
      expect(refs(line.seq), `${line.line}'s entry`).toEqual([id]);
      expect(refs(line.readySeq), `${line.line}'s content.ready`).toContain(id);
    }
    expect(rows("SELECT count(*) AS n FROM content_refs WHERE id NOT IN (SELECT id FROM content)")[0]!.n).toBe(0);
    // Two files with the same bytes now have a row each.
    const [a, b] = kept.shared.map((index) => kept.lines[index]!);
    expect(sourceContentId(sourceOfLine(a!))).not.toBe(sourceContentId(sourceOfLine(b!)));

    // What the lines open now: the file as it is, "deleted" when it is gone, "deleted" for the row no line names.
    const open = (id: string, seq: number) => svc.open({ t: "content.open", req: "o", owner: svc.serverId, id, variant: "original", entry: { stream: kept.stream, seq } });
    for (const line of kept.lines) {
      const answer = await open(sourceContentId(sourceOfLine(line)), line.seq);
      if (line.deleted) expect(answer, line.line).toMatchObject({ t: "content.gone", reason: "deleted" });
      else expect(answer.t === "content.file" && readFileSync(answer.path).equals(line.bytes), line.line).toBe(true);
    }
    const lost = rows("SELECT seq FROM content_refs WHERE id = ?", kept.unnamed[0]!)[0]!;
    expect(await open(kept.unnamed[0]!, Number(lost.seq))).toMatchObject({ t: "content.gone", reason: "deleted" });

    // Files: the copies are gone; the user's files and the bots' other files are untouched.
    expect(existsSync(pinsDir(dataDir))).toBe(false);
    for (const folder of kept.lineMedia) expect(existsSync(folder)).toBe(false);
    for (const file of kept.keep) expect(existsSync(file)).toBe(true);
    for (const line of kept.lines.filter((l) => !l.deleted)) expect(readFileSync(line.file).equals(line.bytes)).toBe(true);
    expect(audits).toContain("no-pins: 11 rows now reference their sources, 1 with no line are gone");
    expect(audits.some((text) => text.startsWith(`no-pins: removed ${kept.pinFiles.length} pin files (`) && text.includes("and 2 line-media folders (2 files,"))).toBe(true);
  });

  it("runs again as a no-op: nothing converted, flushed, removed or logged", async () => {
    await (await service().recover()).removing;
    const marks: Array<{ pins: number }> = [];
    const audits: string[] = [];
    const again = await service({ store: watchedStore(marks), audit: (text) => audits.push(text) }).recover();
    expect([again.converted, again.gone]).toEqual([0, 0]);
    expect(await again.removing).toEqual({ keptPins: 0, pinFiles: 0, pinBytes: 0, lineMediaFolders: 0, lineMediaFiles: 0, lineMediaBytes: 0 });
    expect(marks).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("a crash between the commit and the removal: the copies stay, and the next start removes them", async () => {
    const audits: string[] = [];
    const failing = service({ audit: (text) => audits.push(text), remove: async () => { throw Object.assign(new Error("killed"), { code: "EKILLED" }); } });
    const first = await failing.recover();
    expect(first.converted).toBe(11);
    expect(await first.removing).toMatchObject({ pinFiles: 0, lineMediaFolders: 0 });
    for (const file of kept.pinFiles) expect(existsSync(file)).toBe(true);
    expect(audits.filter((text) => text.includes("EKILLED")).length).toBe(kept.pinFiles.length + kept.lineMedia.length);
    const next = await service().recover();
    expect([next.converted, next.gone]).toEqual([0, 0]);
    expect(await next.removing).toMatchObject({ pinFiles: kept.pinFiles.length, lineMediaFolders: 2 });
    expect(existsSync(pinsDir(dataDir))).toBe(false);
  });

  it("a failed rows command removes nothing", async () => {
    const audits: string[] = [];
    const broken: ContentStore = { submit: () => Promise.reject(new Error("disk full")), openReader: () => store.openReader() };
    const recovered = await service({ store: broken, audit: (text) => audits.push(text) }).recover();
    expect(await recovered.removing).toBeNull();
    for (const file of kept.pinFiles) expect(existsSync(file)).toBe(true);
    for (const folder of kept.lineMedia) expect(existsSync(folder)).toBe(true);
    expect(audits).toEqual(["no-pins: moving rows to their sources failed (disk full); nothing removed"]);
  });

  it("keeps every pin file while a row still names one (a clone row, or a path inside the pins folder)", async () => {
    const audits: string[] = [];
    const reader = store.openReader();
    try {
      const host = { store, db: () => reader, dataDir, audit: (text: string) => audits.push(text) };
      const freed = await removeCopies(host);
      expect(freed.keptPins).toBe(12);
      expect(freed.pinFiles).toBe(0);
      for (const file of kept.pinFiles) expect(existsSync(file)).toBe(true);
      await (await service().recover()).removing;
      mkdirSync(pinsDir(dataDir), { recursive: true });
      const stray = join(pinsDir(dataDir), "00112233445566778899aabbccddeeff");
      writeFileSync(stray, "x");
      await store.submit((db) => db.prepare("INSERT INTO content (id, size, type, pin, path, state, createdAt) VALUES ('sha256:00', 1, 'image/png', 'path', ?, 'ready', 1)").run(stray));
      expect((await removeCopies(host)).keptPins).toBe(1);
      expect(existsSync(stray)).toBe(true);
    } finally { reader.close(); }
    expect(audits).toContain("no-pins: 12 content rows still name a pin; no pin file removed");
  });
});

describe("removes only Botling's own copies", () => {
  async function removeNow(): Promise<void> {
    await (await service().recover()).removing;
  }

  it("a link in the pins folder is removed as a link; its target and a file of another name stay", async () => {
    const user = join(root, "user");
    mkdirSync(user);
    writeFileSync(join(user, "thesis.pdf"), "mine");
    symlinkSync(join(user, "thesis.pdf"), join(pinsDir(dataDir), "ffffffffffffffffffffffffffffffff"));
    writeFileSync(join(pinsDir(dataDir), "README"), "not a pin");
    mkdirSync(join(pinsDir(dataDir), "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"));
    await removeNow();
    expect(readFileSync(join(user, "thesis.pdf"), "utf8")).toBe("mine");
    expect(readdirSync(pinsDir(dataDir)).sort()).toEqual(["README", "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"]);
  });

  it("a pins folder or a line-media folder that is a link, or under a linked bot folder, is never entered", async () => {
    const user = join(root, "user");
    mkdirSync(join(user, "line-media"), { recursive: true });
    writeFileSync(join(user, "0123456789abcdef0123456789abcdef"), "mine");
    writeFileSync(join(user, "line-media", "photo.png"), "mine");
    // The pins folder itself a link to the user's folder.
    rmSync(pinsDir(dataDir), { recursive: true });
    symlinkSync(user, pinsDir(dataDir));
    // A bot's line-media a link; another bot's folder a link; a folder whose name is no bot's.
    rmSync(lineMediaDir(dataDir, kept.botId), { recursive: true });
    symlinkSync(join(user, "line-media"), lineMediaDir(dataDir, kept.botId));
    symlinkSync(user, join(dataDir, "projects", "linked-bot"));
    mkdirSync(join(dataDir, "projects", "not a bot", "line-media"), { recursive: true });
    writeFileSync(join(dataDir, "projects", "not a bot", "line-media", "x.png"), "x");
    await removeNow();
    expect(readFileSync(join(user, "0123456789abcdef0123456789abcdef"), "utf8")).toBe("mine");
    expect(readFileSync(join(user, "line-media", "photo.png"), "utf8")).toBe("mine");
    expect(existsSync(join(dataDir, "projects", "not a bot", "line-media", "x.png"))).toBe(true);
    // The other bot's own line-media still goes.
    expect(existsSync(kept.lineMedia[1]!)).toBe(false);
  });
});
