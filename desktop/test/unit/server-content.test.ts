// The content path's local part on the server (M1 step 13, protocol v1 §9A.2–§9A.4, §9A.7, D44): named files,
// references in the entry's transaction, `content.find` / `content.open`. User decision 2026-12-15: no copy is kept; a
// line's content id names its source file, `content.open` answers the file as it is now, and a deleted one is `deleted`.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StreamId } from "../../src/protocol";
import { serveContentFile } from "../../src/server/content/serve-file";
import { ContentService, contentLineHook, finishedLine, namedFiles, pathOfFileRef, sourceContentId, type LineLike } from "../../src/server/content";
import { EventTap, TxScope } from "../../src/server/effects";
import { appendEntries, ensureStream } from "../../src/server/log";
import { openServerStore, type ServerStore } from "../../src/server/store";
import { until } from "../helpers";

const BOT = "bot-a";
const STREAM = `bot:${BOT}` as StreamId;
/** The content id of a file: its source (real path), never its bytes. */
const idOf = (path: string) => sourceContentId(realpathSync(path));

let root: string;
let dataDir: string;
let media: string;
let store: ServerStore;
let service: ContentService;

function line(id: string, text: string, attachments: LineLike["attachments"] = []): LineLike {
  return { id, text, attachments };
}
const messageBody = (l: LineLike) => ({ botId: BOT, message: { id: l.id, role: "bot", text: l.text, time: "2026-11-14T00:00:00.000Z", state: "done" } });

function bytes(seed: string, size: number): Buffer {
  const out = Buffer.alloc(size);
  let x = createHash("sha256").update(seed).digest();
  for (let at = 0; at < size; at += 32) { x.copy(out, at); x = createHash("sha256").update(x).digest(); }
  return out;
}

async function openService(options: Partial<ConstructorParameters<typeof ContentService>[0]> = {}): Promise<ContentService> {
  return new ContentService({ store, dataDir, serverId: store.meta("serverId")!, ...options });
}

async function postLine(l: LineLike, svc = service) {
  const { entries, ready } = await svc.appendLine(STREAM, BOT, l, [{ kind: "message.added", body: messageBody(l) }]);
  return { entry: entries[0]!, ready };
}

const rows = (sql: string, ...params: Array<string | number>) => {
  const reader = store.openReader();
  try { return reader.prepare(sql).all(...params); } finally { reader.close(); }
};

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "botling-content-"));
  dataDir = join(root, "data");
  media = join(root, "media");
  mkdirSync(media, { recursive: true });
  store = await openServerStore(dataDir);
  await store.submit((db) => ensureStream(db, STREAM));
  service = await openService();
});

afterEach(async () => {
  await service.close();
  await store.close();
  rmSync(root, { recursive: true, force: true });
});

describe("named files", () => {
  it("reads file URLs, absolute Markdown targets and attachments; indexed kinds only; no protected files", () => {
    const text = [
      "![plot](file:///work/out/plot.png) and the video file:///work/out/clip%20one.mp4",
      "[report](/work/out/report.pdf) [data](/work/out/data.csv) [again](file:///work/out/plot.png)",
      "![key](/home/me/.ssh/id.png) [own](/srv/data/x.pdf)",
    ].join("\n");
    const found = namedFiles(line("m1", text, [{ url: "file:///work/in/photo.jpg", name: "photo.jpg" }]), { dataDir: "/srv/data" });
    expect(found.map((file) => [file.path, file.kind, file.type])).toEqual([
      ["/work/out/plot.png", "image", "image/png"],
      ["/work/out/clip one.mp4", "video", "video/mp4"],
      ["/work/out/report.pdf", "pdf", "application/pdf"],
      ["/work/in/photo.jpg", "image", "image/jpeg"],
    ]);
  });

  it("matches the renderer's file references to the same path", () => {
    expect(pathOfFileRef("file:///a/b%20c.mp4")).toBe("/a/b c.mp4");
    expect(pathOfFileRef("file:///a/b c.mp4")).toBe("/a/b c.mp4"); // `file://` + a raw path (localMediaSource)
    expect(pathOfFileRef("/a/./b.png")).toBe("/a/b.png");
    expect([pathOfFileRef("https://x/y.png"), pathOfFileRef("//host/y.png"), pathOfFileRef("pending:abc")]).toEqual([null, null, null]);
  });

  it("finishedLine takes a finished message.added/updated, never a streaming one", () => {
    const message = { id: "m1", role: "bot", text: "x", time: "t", state: "done" };
    expect(finishedLine({ type: "message.added", botId: BOT, message })?.line.id).toBe("m1");
    expect(finishedLine({ type: "message.updated", botId: BOT, message: { ...message, state: "streaming" } })).toBeNull();
    expect(finishedLine({ type: "turn.finished", botId: BOT })).toBeNull();
  });
});

describe("a finished line naming a video, a picture and a PDF", () => {
  it("gets its source rows, content_refs and content_names in the entry's transaction, then content.ready; no copy", async () => {
    const files = { video: join(media, "clip.mp4"), picture: join(media, "plot.png"), pdf: join(media, "report.pdf") };
    const data = { video: bytes("v", 3 * 1024 * 1024 + 17), picture: bytes("p", 40_000), pdf: Buffer.concat([Buffer.from("%PDF-1.7\n"), bytes("d", 90_000)]) };
    for (const key of Object.keys(files) as Array<keyof typeof files>) writeFileSync(files[key], data[key]);
    const l = line("m1", `![v](${pathToFileURL(files.video).href}) ![p](${files.picture}) [r](${pathToFileURL(files.pdf).href})`);
    const { entry, ready } = await postLine(l);

    const names = rows("SELECT path, id FROM content_names WHERE stream = ? AND seq = ? ORDER BY path", STREAM, entry.seq);
    expect(names.map((row) => row.id).sort()).toEqual([idOf(files.video), idOf(files.picture), idOf(files.pdf)].sort());
    const content = rows("SELECT id, pin, path, state, size FROM content ORDER BY id");
    expect(content.every((row) => row.pin === "path" && row.state === "ready")).toBe(true);
    expect(content.map((row) => row.path).sort()).toEqual(Object.values(files).map((file) => realpathSync(file)).sort());
    expect(rows("SELECT id FROM content_refs WHERE stream = ? AND seq = ? ORDER BY id", STREAM, entry.seq).map((row) => row.id).sort()).toEqual(names.map((row) => row.id).sort());

    const readyEntries = await ready;
    expect(readyEntries.map((e) => e.kind)).toEqual(["content.ready", "content.ready", "content.ready"]);
    const byPath = new Map(readyEntries.map((e) => [String((e.body as { url: string }).url), e.body as { ref: { id: string; size: number; kind: string; state: string; pin: string } }]));
    for (const key of Object.keys(files) as Array<keyof typeof files>) {
      const ref = byPath.get(pathToFileURL(files[key]).href)!.ref;
      expect(ref).toMatchObject({ id: idOf(files[key]), size: data[key].length, state: "ready", pin: "path" });
    }
    expect(byPath.get(pathToFileURL(files.pdf).href)!.ref.kind).toBe("pdf");
    // Each content.ready entry references its id too.
    const after = rows("SELECT id, seq FROM content_refs WHERE stream = ? ORDER BY seq, id", STREAM);
    for (const e of readyEntries) expect(after.some((row) => Number(row.seq) === e.seq && row.id === (e.body as { ref: { id: string } }).ref.id)).toBe(true);

    const found = service.find({ t: "content.find", req: "f1", botId: BOT, line: "m1", url: `file://${files.video}` });
    expect(found.ref).toMatchObject({ id: idOf(files.video), state: "ready", entry: { stream: STREAM, seq: entry.seq } });
    const opened = await service.open({ t: "content.open", req: "o1", owner: service.serverId, id: found.ref!.id, variant: "original", entry: found.ref!.entry });
    expect(opened).toMatchObject({ t: "content.file", path: realpathSync(files.video), pin: "path", type: "video/mp4" });
    if (opened.t === "content.file") expect(opened.sig.size).toBe(data.video.length);
    // Nothing kept: no pins folder, no chunk hashes.
    expect(existsSync(service.pinsDir)).toBe(false);
    expect(rows("SELECT count(*) AS n FROM content WHERE chunkHashes IS NOT NULL OR statSig IS NOT NULL")[0]!.n).toBe(0);
  });
});

describe("content.open checks the proof of reference", () => {
  it("refuses an id the named entry does not reference, another owner, a variant, and finds nothing for an unnamed file", async () => {
    const a = join(media, "a.png");
    const b = join(media, "b.png");
    writeFileSync(a, bytes("a", 1000));
    writeFileSync(b, bytes("b", 1000));
    const first = await postLine(line("m1", `![a](${a})`));
    const second = await postLine(line("m2", `![b](${b})`));
    await first.ready;
    await second.ready;
    const idA = idOf(a);
    const idB = idOf(b);
    const open = (id: string, seq: number, extra: Record<string, string> = {}) =>
      service.open({ t: "content.open", req: "o", owner: service.serverId, id, variant: "original", entry: { stream: STREAM, seq }, ...extra });
    expect((await open(idA, first.entry.seq)).t).toBe("content.file");
    expect(await open(idB, first.entry.seq)).toMatchObject({ t: "content.gone", reason: "denied" });
    expect(await open(idA, second.entry.seq)).toMatchObject({ t: "content.gone", reason: "denied" });
    expect(await service.open({ t: "content.open", req: "o", owner: service.serverId, id: idA, variant: "original", entry: { stream: "bot:other" as StreamId, seq: first.entry.seq } })).toMatchObject({ reason: "denied" });
    expect(await open(idA, first.entry.seq, { owner: "someone-else" })).toMatchObject({ reason: "offline" });
    expect(await open(idA, first.entry.seq, { variant: "poster" })).toMatchObject({ reason: "deleted" });
    expect(service.find({ t: "content.find", req: "f", botId: BOT, line: "m1", url: pathToFileURL(b).href }).ref).toBeNull();
    expect(service.find({ t: "content.find", req: "f", botId: BOT, line: "m2", url: pathToFileURL(b).href }).ref?.id).toBe(idB);
  });
});

describe("a line shows its file as it is now (no kept copy)", () => {
  const open = (id: string, seq: number) => service.open({ t: "content.open", req: "o", owner: service.serverId, id, variant: "original", entry: { stream: STREAM, seq } });

  it("a rewritten file: the old line answers the new bytes, with the new signature", async () => {
    const file = join(media, "render.mp4");
    writeFileSync(file, bytes("v1", 2 * 1024 * 1024 + 5));
    const first = await postLine(line("m1", `![v](${file})`));
    await first.ready;
    const v2 = bytes("v2", 3 * 1024 * 1024 + 1);
    writeFileSync(file, v2);
    const now = await open(idOf(file), first.entry.seq);
    expect(now.t).toBe("content.file");
    if (now.t === "content.file") {
      expect(readFileSync(now.path).equals(v2)).toBe(true);
      const stat = statSync(file, { bigint: true });
      expect(now.sig).toEqual({ size: v2.length, mtimeNs: String(stat.mtimeNs), ino: String(stat.ino) });
    }
    // A later line naming the file shares its row; both lines open it.
    const second = await postLine(line("m2", `![v](${file})`));
    expect((await second.ready).map((e) => (e.body as { ref: { id: string } }).ref.id)).toEqual([idOf(file)]);
    expect(rows("SELECT count(*) AS n FROM content")[0]!.n).toBe(1);
    expect(rows("SELECT size FROM content")[0]!.size).toBe(v2.length);
    expect((await open(idOf(file), first.entry.seq)).t).toBe("content.file");
    expect((await open(idOf(file), second.entry.seq)).t).toBe("content.file");
  });

  it("a deleted file answers gone{deleted}; the same file made again plays again", async () => {
    const file = join(media, "gone.png");
    writeFileSync(file, bytes("g", 4000));
    const id = idOf(file);
    const posted = await postLine(line("m1", `![p](${file})`));
    await posted.ready;
    unlinkSync(file);
    expect(await open(id, posted.entry.seq)).toMatchObject({ t: "content.gone", reason: "deleted" });
    // The line still finds its reference (the page asks it, then shows 「檔案已刪除」 for the open's answer).
    expect(service.find({ t: "content.find", req: "f", botId: BOT, line: "m1", url: pathToFileURL(file).href }).ref?.id).toBe(id);
    writeFileSync(file, bytes("g2", 10));
    expect((await open(id, posted.entry.seq)).t).toBe("content.file");
  });

  it("a source replaced by a folder answers deleted; by a link to a protected file answers denied", async () => {
    const file = join(media, "turns.png");
    writeFileSync(file, bytes("t", 100));
    const id = idOf(file);
    const posted = await postLine(line("m1", `![p](${file})`));
    await posted.ready;
    rmSync(file);
    mkdirSync(file);
    expect(await open(id, posted.entry.seq)).toMatchObject({ t: "content.gone", reason: "deleted" });
    rmSync(file, { recursive: true });
    // The server's own database, reached through a link where the picture was: never served.
    symlinkSync(join(dataDir, "server.db"), file);
    expect(existsSync(join(dataDir, "server.db"))).toBe(true);
    expect(await open(id, posted.entry.seq)).toMatchObject({ t: "content.gone", reason: "denied" });
  });

  it("a source replaced by a link to another ordinary file: main is handed the target's real path, and serves its bytes", async () => {
    const file = join(media, "swapped.png");
    writeFileSync(file, bytes("before", 300));
    const id = idOf(file);
    const posted = await postLine(line("m1", `![p](${file})`));
    await posted.ready;
    const other = join(media, "elsewhere.png");
    const otherBytes = bytes("elsewhere", 900);
    writeFileSync(other, otherBytes);
    rmSync(file);
    symlinkSync(other, file);
    const opened = await open(id, posted.entry.seq);
    expect(opened).toMatchObject({ t: "content.file", path: realpathSync.native(other) });
    if (opened.t !== "content.file") return;
    // Main opens the path without following a link: a path with the link left in it would answer changed.
    const served = await serveContentFile(opened, new Request("x:"));
    expect(served.status).toBe(200);
    expect(Buffer.from(await served.arrayBuffer()).equals(otherBytes)).toBe(true);
  });

  it("two files with the same bytes keep two rows: rewriting one never shows in the other's line", async () => {
    const a = join(media, "a.png");
    const b = join(media, "b.png");
    const same = bytes("same", 70_000);
    writeFileSync(a, same);
    writeFileSync(b, same);
    const first = await postLine(line("m1", `![a](${a})`));
    const second = await postLine(line("m2", `![b](${b})`));
    await first.ready;
    await second.ready;
    expect(rows("SELECT id FROM content ORDER BY id").map((row) => row.id)).toEqual([idOf(a), idOf(b)].sort());
    writeFileSync(a, bytes("other", 10));
    const shown = await open(idOf(b), second.entry.seq);
    expect(shown.t === "content.file" && readFileSync(shown.path).equals(same)).toBe(true);
  });

  it("a link named in a line: the row is its target's, and a link to a protected file is never indexed", async () => {
    const target = join(media, "real.png");
    writeFileSync(target, bytes("r", 50));
    const link = join(media, "link.png");
    symlinkSync(target, link);
    const keyDir = join(root, ".ssh");
    mkdirSync(keyDir);
    writeFileSync(join(keyDir, "id.png"), "secret");
    const sneaky = join(media, "key.png");
    symlinkSync(join(keyDir, "id.png"), sneaky);
    const posted = await postLine(line("m1", `![l](${link}) ![k](${sneaky})`));
    await posted.ready;
    expect(rows("SELECT id, path FROM content").map((row) => [row.id, row.path])).toEqual([[idOf(target), realpathSync(target)]]);
    expect(service.find({ t: "content.find", req: "f", botId: BOT, line: "m1", url: pathToFileURL(sneaky).href }).ref).toBeNull();
  });
});

describe("recovery at start", () => {
  it("on a store with nothing kept: converts nothing, removes nothing, and logs nothing", async () => {
    const audits: string[] = [];
    await service.close();
    service = await openService({ audit: (text) => audits.push(text) });
    const file = join(media, "p.png");
    writeFileSync(file, bytes("p", 5000));
    await (await postLine(line("m1", `![p](${file})`))).ready;
    const recovered = await service.recover();
    expect([recovered.converted, recovered.gone]).toEqual([0, 0]);
    expect(await recovered.removing).toMatchObject({ keptPins: 0, pinFiles: 0, lineMediaFolders: 0 });
    expect(audits).toEqual([]);
    expect(rows("SELECT id FROM content").map((row) => row.id)).toEqual([idOf(file)]);
  });
});

describe("on the event tap (step 6), and the line's later updates", () => {
  const waitFor = async (check: () => boolean) => { await until(check, { timeout: 3_000, every: 10, what: "the condition" }); };

  it("a finished line the engine emits gets its references in the entry's transaction, then content.ready", async () => {
    const scope = new TxScope(store);
    const tap = new EventTap({ scope, hooks: { lineStored: contentLineHook(service, scope) } });
    const video = join(media, "out.mp4");
    writeFileSync(video, bytes("tap", 2 * 1024 * 1024 + 5));
    const message = (state: string) => ({ id: "m7", role: "bot", text: `done ![v](${pathToFileURL(video).href})`, time: "2026-11-14T00:00:00.000Z", state });
    // While it streams: no reference. Its finishing update: references in the same transaction as that entry.
    tap.event({ type: "message.added", botId: BOT, message: message("streaming") } as never);
    await waitFor(() => tap.waiting === 0 && rows("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'message.added'", STREAM)[0]!.n === 1);
    expect(rows("SELECT count(*) AS n FROM content_refs")[0]!.n).toBe(0);
    tap.event({ type: "message.updated", botId: BOT, message: message("done") } as never);
    await waitFor(() => rows("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'message.updated'", STREAM)[0]!.n === 1);
    const updated = rows("SELECT seq FROM entries WHERE stream = ? AND kind = 'message.updated'", STREAM)[0]!;
    expect(rows("SELECT seq FROM content_names WHERE stream = ? AND line = 'm7'", STREAM).map((row) => Number(row.seq))).toEqual([Number(updated.seq)]);
    await waitFor(() => rows("SELECT count(*) AS n FROM entries WHERE stream = ? AND kind = 'content.ready'", STREAM)[0]!.n === 1);
    await service.idle();
    expect(rows("SELECT id FROM content_names WHERE line = 'm7'")[0]!.id).toBe(idOf(video));
    const found = service.find({ t: "content.find", req: "f", botId: BOT, line: "m7", url: pathToFileURL(video).href });
    expect(found.ref?.state).toBe("ready");
    expect((await service.open({ t: "content.open", req: "o", owner: service.serverId, id: found.ref!.id, variant: "original", entry: found.ref!.entry })).t).toBe("content.file");
  });

  it("a later update naming the same file references the same id and announces nothing new, rewritten or not", async () => {
    const picture = join(media, "plot.png");
    writeFileSync(picture, bytes("one", 9000));
    const l = line("m1", `![p](${picture})`);
    const first = await postLine(l);
    await first.ready;
    const again = await postLine(l); // e.g. a reaction updated the line
    expect(await again.ready).toEqual([]);
    writeFileSync(picture, bytes("two", 9001));
    const third = await postLine(l);
    expect(await third.ready).toEqual([]);
    expect(rows("SELECT id, seq FROM content_refs WHERE seq IN (?, ?, ?) ORDER BY seq", first.entry.seq, again.entry.seq, third.entry.seq).map((row) => row.id))
      .toEqual([idOf(picture), idOf(picture), idOf(picture)]);
    // Every entry of the line opens the file as it is now.
    const opened = await service.open({ t: "content.open", req: "o", owner: service.serverId, id: idOf(picture), variant: "original", entry: { stream: STREAM, seq: first.entry.seq } });
    expect(opened.t === "content.file" && readFileSync(opened.path).equals(bytes("two", 9001))).toBe(true);
  });

  it("a file deleted between the line's commit and content.ready still gets its reference; open answers deleted", async () => {
    const video = join(media, "fast.mp4");
    writeFileSync(video, bytes("before", 300_000));
    const id = idOf(video);
    const l = line("m1", `![v](${video})`);
    const noted = await store.submit((db) => {
      const [entry] = appendEntries(db, STREAM, [{ kind: "message.added", body: messageBody(l) }], { now: Date.now() });
      return service.noteLine(db, BOT, l, entry!);
    });
    unlinkSync(video);
    expect((await service.afterCommit(noted!)).map((e) => e.kind)).toEqual(["content.ready"]);
    const found = service.find({ t: "content.find", req: "f", botId: BOT, line: "m1", url: `file://${video}` });
    expect(found.ref?.id).toBe(id);
    expect(await service.open({ t: "content.open", req: "o", owner: service.serverId, id, variant: "original", entry: found.ref!.entry })).toMatchObject({ t: "content.gone", reason: "deleted" });
    expect(existsSync(service.pinsDir)).toBe(false);
  });
});
