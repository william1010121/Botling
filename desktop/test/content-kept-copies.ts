// A store as a server before 2026-12-15 left it (no-pins.ts): content rows named by the SHA-256 of the bytes, kept as a
// clone or copy in `<data>/content/pins/<32 hex>` (or a `pin: path` row), with chunk hashes, pending aliases, content.ready
// entries, and the 2.x core's `projects/<bot>/line-media/<line>/…` copies. Used by the migration's unit and crash tests.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { StreamId } from "../src/protocol";
import { lineMediaDir, pinsDir } from "../src/server/content";
import { appendEntries, ensureStream } from "../src/server/log";
import type { ServerStore } from "../src/server/store";

export interface KeptCopies {
  stream: StreamId;
  botId: string;
  /** Each line: its entry, the file it names, the old id, and whether the file was deleted since. */
  lines: Array<{ line: string; seq: number; readySeq: number; file: string; bytes: Buffer; oldId: string; deleted: boolean }>;
  /** Pin files of rows (each named by a row) and orphans (no row names them). */
  pinFiles: string[];
  /** The old ids of rows no line names. */
  unnamed: string[];
  /** Two files with the same bytes, one old row: [line a, line b] indexes into `lines`. */
  shared: [number, number];
  /** `projects/<bot>/line-media` folders and a file beside one that must stay. */
  lineMedia: string[];
  keep: string[];
}

const hashId = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const pinName = () => randomBytes(16).toString("hex");

/**
 * Seeds `count` lines (at least 4), each naming one picture in `mediaDir` kept as a copy; every fifth file deleted since;
 * lines 0 and 1 name two files with the same bytes (one old row); one row no line names; an orphan and a partial pin;
 * two bots' line-media folders.
 */
export async function seedKeptCopies(store: ServerStore, dataDir: string, mediaDir: string, count: number, botId = "kept"): Promise<KeptCopies> {
  const stream = `bot:${botId}` as StreamId;
  const pins = pinsDir(dataDir);
  mkdirSync(pins, { recursive: true });
  mkdirSync(mediaDir, { recursive: true });
  const lines: KeptCopies["lines"] = [];
  const pinFiles: string[] = [];
  const rowPins = new Map<string, string>();
  const planned = Array.from({ length: count }, (_, index) => {
    const file = join(mediaDir, `plot-${index}.png`);
    const bytes = index === 1 ? Buffer.from(`picture-0`) : Buffer.from(`picture-${index}`);
    writeFileSync(file, bytes);
    const oldId = hashId(bytes);
    if (!rowPins.has(oldId)) {
      const pin = join(pins, pinName());
      writeFileSync(pin, bytes);
      pinFiles.push(pin);
      rowPins.set(oldId, pin);
    }
    return { index, file, bytes, oldId };
  });
  const unnamedBytes = Buffer.from("no line names me");
  const unnamedPin = join(pins, pinName());
  writeFileSync(unnamedPin, unnamedBytes);
  pinFiles.push(unnamedPin);
  const orphan = join(pins, pinName());
  writeFileSync(orphan, "orphan");
  const partial = join(pins, `${pinName()}.partial`);
  writeFileSync(partial, "partial");
  pinFiles.push(orphan, partial);

  await store.submit((db) => {
    ensureStream(db, stream);
    const insertContent = db.prepare("INSERT OR IGNORE INTO content (id, size, type, pin, path, statSig, chunkHashes, state, createdAt) VALUES (?, ?, 'image/png', ?, ?, ?, ?, 'ready', 1)");
    const insertRef = db.prepare("INSERT OR IGNORE INTO content_refs (id, stream, seq) VALUES (?, ?, ?)");
    const insertName = db.prepare("INSERT INTO content_names (stream, seq, line, path, id, sig) VALUES (?, ?, ?, ?, ?, ?)");
    for (const { index, file, bytes, oldId } of planned) {
      insertContent.run(oldId, bytes.length, index % 2 ? "clone" : "copy", rowPins.get(oldId)!, JSON.stringify({ size: bytes.length, mtimeNs: "1", ino: "1" }), "AAAA");
      const line = `line-${index}`;
      const message = { id: line, role: "bot", text: `![p](${pathToFileURL(file).href})`, time: "2026-12-01T00:00:00.000Z", state: "done" };
      const [entry] = appendEntries(db, stream, [{ kind: "message.added", body: { botId, message } }], { now: 1 });
      insertRef.run(oldId, stream, entry!.seq);
      insertName.run(stream, entry!.seq, line, file, oldId, JSON.stringify({ size: bytes.length, mtimeNs: "1", ino: "1" }));
      const ref = { owner: "x", id: oldId, size: bytes.length, type: "image/png", name: "p.png", kind: "image", pin: "copy", state: "ready" };
      const [ready] = appendEntries(db, stream, [{ kind: "content.ready", body: { botId, lineId: line, url: pathToFileURL(file).href, ref } }], { now: 1 });
      insertRef.run(oldId, stream, ready!.seq);
      lines.push({ line, seq: entry!.seq, readySeq: ready!.seq, file, bytes, oldId, deleted: index % 5 === 4 });
      if (index % 3 === 0) db.prepare("INSERT OR IGNORE INTO content_aliases (pending, id) VALUES (?, ?)").run(`pending:${randomBytes(8).toString("hex")}`, oldId);
    }
    const unnamed = hashId(unnamedBytes);
    insertContent.run(unnamed, unnamedBytes.length, "copy", unnamedPin, null, null);
    const [entry] = appendEntries(db, stream, [{ kind: "message.added", body: { botId, message: { id: "lost", role: "bot", text: "lost", time: "2026-12-01T00:00:00.000Z", state: "done" } } }], { now: 1 });
    insertRef.run(unnamed, stream, entry!.seq);
  });
  for (const line of lines) if (line.deleted) unlinkSync(line.file);

  const lineMedia: string[] = [];
  const keep: string[] = [];
  for (const bot of [botId, "B0A1C2D3-0000-4000-8000-000000000001"]) {
    const folder = lineMediaDir(dataDir, bot);
    mkdirSync(join(folder, "line-1"), { recursive: true });
    writeFileSync(join(folder, "line-1", "0123.png"), "old copy");
    lineMedia.push(folder);
    const beside = join(dataDir, "projects", bot, "store.json");
    writeFileSync(beside, "{}");
    keep.push(beside);
  }
  return { stream, botId, lines, pinFiles, unnamed: [hashId(unnamedBytes)], shared: [0, 1], lineMedia, keep };
}
