// SIGKILL crash tests of the content index (M1 brief step 13) and of the move off kept copies (no-pins.ts, 2026-12-15),
// with a child (test/fixtures/server-content-crash-child.ts) killed with SIGKILL at a random moment.
// - Lines: the child posts finished lines naming a video, a picture and a PDF. After reopening: every acknowledged line is
//   there; no line entry is without its content_refs/content_names rows and no such row is without its entry; every
//   reference names a content row, and every row is its source's (no copy is ever made: no pins folder); every
//   content.ready entry is matched by its rows. Recovery at start then changes nothing.
// - Migration: the child runs recovery at start over a store seeded with old kept copies. Killed anywhere, no pin file
//   is gone while a row still names one; the next start finishes the job, and the one after it does nothing. Half the
//   runs are killed 0-20 ms after the rows committed, and at least half of those must land before the removal finished.
//
// Knobs (environment): V3_CONTENT_CRASH_RUNS=20, V3_CONTENT_MIGRATE_CRASH_RUNS=12, V3_CONTENT_CRASH_DIR=<folder>
// (default: the OS temp folder).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import type { StreamId } from "../../src/protocol";
import { ContentService, isSourceRow, pinsDir, rowsNamingPins, sourceContentId } from "../../src/server/content";
import { seedKeptCopies } from "../content-kept-copies";
import { openReaderDb, openServerStore, type Db } from "../../src/server/store";

const RUNS = Number(process.env.V3_CONTENT_CRASH_RUNS || 20);
const MIGRATE_RUNS = Number(process.env.V3_CONTENT_MIGRATE_CRASH_RUNS || 12);
const STREAM = "bot:crash" as StreamId;
const root = mkdtempSync(join(process.env.V3_CONTENT_CRASH_DIR || tmpdir(), "botling-content-crash-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Runs the child and kills it `killAfterMs` after it says `killOn`. */
function childRun(script: string, dataDir: string, mediaDir: string, mode: string, killAfterMs: number, killOn = "ready") {
  return new Promise<{ acked: Set<number>; announced: Set<number>; said: Set<string>; stderr: string; signal: string | null }>((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", script, dataDir, mediaDir, mode], { stdio: ["ignore", "pipe", "pipe"] });
    const acked = new Set<number>();
    const announced = new Set<number>();
    const said = new Set<string>();
    let buffer = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        said.add(line);
        if (line === killOn) timer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
        else if (line.startsWith("ack ")) acked.add(Number(line.slice(4)));
        else if (line.startsWith("announced ")) announced.add(Number(line.slice(10)));
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (_code, signal) => { clearTimeout(timer); resolve({ acked, announced, said, stderr, signal }); });
  });
}

/** Every rule of the content index over the store as it is; returns what is broken. */
function problems(db: Db, acked: Set<number>): string[] {
  const out: string[] = [];
  const entries = db.prepare("SELECT seq, kind, body FROM entries WHERE stream = ? ORDER BY seq").all(STREAM);
  const lines = new Set(entries.filter((row) => row.kind === "message.added").map((row) => Number(row.seq)));
  const ready = entries.filter((row) => row.kind === "content.ready").map((row) => ({ seq: Number(row.seq), body: JSON.parse(String(row.body)) as { lineId: string; url: string; ref: { id: string } } }));
  const readySeqs = new Set(ready.map((item) => item.seq));
  const names = db.prepare("SELECT seq, line, path, id FROM content_names WHERE stream = ?").all(STREAM);
  const refs = db.prepare("SELECT id, seq FROM content_refs WHERE stream = ?").all(STREAM);
  const content = new Map(db.prepare("SELECT id, pin, path, state FROM content").all().map((row) => [String(row.id), row]));
  for (const seq of acked) if (!lines.has(seq)) out.push(`acknowledged line ${seq} lost`);
  for (const seq of lines) {
    const nameIds = new Set(names.filter((row) => Number(row.seq) === seq).map((row) => String(row.id)));
    const refIds = new Set(refs.filter((row) => Number(row.seq) === seq).map((row) => String(row.id)));
    if (names.filter((row) => Number(row.seq) === seq).length !== 3) out.push(`line ${seq}: ${nameIds.size} names, expected 3`);
    if ([...nameIds].sort().join() !== [...refIds].sort().join()) out.push(`line ${seq}: names ${[...nameIds]} vs refs ${[...refIds]}`);
  }
  for (const row of [...names, ...refs]) {
    const seq = Number(row.seq);
    if (!lines.has(seq) && !readySeqs.has(seq)) out.push(`row at ${seq} without its entry`);
  }
  for (const row of refs) if (!content.has(String(row.id))) out.push(`ref ${row.id} at ${row.seq} without a content row`);
  for (const row of content.values()) {
    if (!isSourceRow({ id: String(row.id), pin: String(row.pin), path: String(row.path ?? ""), state: String(row.state) })) out.push(`row ${row.id} is not its source's`);
  }
  for (const item of ready) {
    if (!refs.some((row) => Number(row.seq) === item.seq && row.id === item.body.ref.id)) out.push(`content.ready ${item.seq} without its ref`);
    const name = names.find((row) => row.line === item.body.lineId && `file://${row.path}` === decodeURI(item.body.url));
    if (!name || name.id !== item.body.ref.id) out.push(`content.ready ${item.seq} does not match its line's name`);
  }
  const integrity = String(db.pragma("integrity_check"));
  if (integrity !== "ok") out.push(`integrity ${integrity}`);
  return out;
}

const stderrOf = (text: string) => text.replace(/.*ExperimentalWarning.*\n?|.*--trace-warnings.*\n?/g, "");

function buildChild(): string {
  const script = join(root, "child.cjs");
  if (!existsSync(script)) {
    buildSync({
      entryPoints: [join(__dirname, "../fixtures/server-content-crash-child.ts")],
      outfile: script, bundle: true, platform: "node", format: "cjs", target: "node22", external: ["node:sqlite"], logLevel: "error",
    });
  }
  return script;
}

describe(`content references survive SIGKILL (${RUNS} runs)`, () => {
  it("never leaves a line entry without its references or a reference without its entry, and never keeps a copy", async () => {
    const script = buildChild();
    const summary: Array<{ run: number; acked: number; announced: number }> = [];
    for (let run = 1; run <= RUNS; run++) {
      const dataDir = join(root, `run-${run}`, "data");
      const mediaDir = join(root, `run-${run}`, "media");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(mediaDir, { recursive: true });
      const killAfterMs = 100 + Math.floor(Math.random() * 900);
      const { acked, announced, stderr, signal } = await childRun(script, dataDir, mediaDir, "lines", killAfterMs);
      expect(stderrOf(stderr), `run ${run}`).toBe("");
      expect(signal).toBe("SIGKILL");

      const store = await openServerStore(dataDir);
      const db = openReaderDb(store.file);
      try {
        expect(problems(db, acked), `run ${run} after the kill`).toEqual([]);
        const service = new ContentService({ store, dataDir, serverId: store.meta("serverId")! });
        const recovered = await service.recover();
        await service.idle();
        expect([recovered.converted, recovered.gone], `run ${run}: recovery converted`).toEqual([0, 0]);
        expect(problems(db, acked), `run ${run} after recovery`).toEqual([]);
        expect(existsSync(pinsDir(dataDir)), `run ${run}: a pins folder`).toBe(false);
        await service.close();
        summary.push({ run, acked: acked.size, announced: announced.size });
      } finally {
        db.close();
        await store.close();
      }
      rmSync(join(root, `run-${run}`), { recursive: true, force: true });
    }
    // The kills must land while lines were being posted.
    expect(summary.filter((r) => r.acked > 0).length).toBeGreaterThanOrEqual(Math.ceil(RUNS * 0.8));
    console.log(`content crash runs: ${JSON.stringify(summary)}`);
  }, Math.max(120_000, RUNS * 15_000));
});

describe(`the move off kept copies survives SIGKILL (${MIGRATE_RUNS} runs)`, () => {
  it("never removes a pin a row still names; the next start finishes; the one after does nothing", async () => {
    const script = buildChild();
    const summary: Array<{ run: number; aimed: boolean; killedAfter: string; pinsLeft: number }> = [];
    for (let run = 1; run <= MIGRATE_RUNS; run++) {
      const dataDir = join(root, `migrate-${run}`, "data");
      const mediaDir = join(root, `migrate-${run}`, "media");
      const seeding = await openServerStore(dataDir);
      const kept = await seedKeptCopies(seeding, dataDir, mediaDir, 600);
      await seeding.close();
      // Odd runs aim at the window that matters (rows committed, copies not all removed yet): 0-20 ms after the child
      // says "converted". Even runs kill anywhere in the first 400 ms after start (also before or during the commit).
      const aimed = run % 2 === 1;
      const killAfterMs = aimed ? Math.floor(Math.random() * 21) : Math.floor(Math.random() * 400);
      const { said, stderr, signal } = await childRun(script, dataDir, mediaDir, "migrate", killAfterMs, aimed ? "converted" : "ready");
      expect(stderrOf(stderr), `run ${run}`).toBe("");
      expect(signal).toBe("SIGKILL");

      const store = await openServerStore(dataDir);
      const db = openReaderDb(store.file);
      try {
        const pinsLeft = kept.pinFiles.filter((file) => existsSync(file)).length;
        // D75 order: a pin file is removed only once no row names one.
        if (pinsLeft < kept.pinFiles.length) expect(rowsNamingPins(db, dataDir), `run ${run}: a removed pin still named`).toBe(0);
        const service = new ContentService({ store, dataDir, serverId: store.meta("serverId")! });
        const next = await service.recover();
        await next.removing;
        expect(existsSync(pinsDir(dataDir)), `run ${run}: pins left`).toBe(false);
        for (const folder of kept.lineMedia) expect(existsSync(folder), `run ${run}: ${folder}`).toBe(false);
        for (const file of kept.keep) expect(existsSync(file), `run ${run}: ${file}`).toBe(true);
        for (const line of kept.lines) {
          const id = sourceContentId(line.deleted ? line.file : realpathSync(line.file));
          expect(db.prepare("SELECT id FROM content_names WHERE line = ?").all(line.line).map((row) => row.id), `run ${run}: ${line.line}`).toEqual([id]);
          if (!line.deleted) expect(readFileSync(line.file).equals(line.bytes)).toBe(true);
        }
        const rowsNow = db.prepare("SELECT id, pin, path, state FROM content").all();
        expect(rowsNow.filter((row) => !isSourceRow({ id: String(row.id), pin: String(row.pin), path: String(row.path ?? ""), state: String(row.state) })), `run ${run}`).toEqual([]);
        expect(Number(db.prepare("SELECT count(*) AS n FROM content_refs WHERE id NOT IN (SELECT id FROM content)").get()!.n), `run ${run}: dangling refs`).toBe(0);
        const after = await service.recover();
        expect([after.converted, after.gone, (await after.removing)?.pinFiles, (await after.removing)?.lineMediaFolders], `run ${run}: the start after`).toEqual([0, 0, 0, 0]);
        await service.close();
        const killedAfter = said.has("removed") ? "removed" : said.has("converted") ? "converted" : said.has("ready") ? "ready" : "start";
        summary.push({ run, aimed, killedAfter, pinsLeft });
      } finally {
        db.close();
        await store.close();
      }
      rmSync(join(root, `migrate-${run}`), { recursive: true, force: true });
    }
    console.log(`no-pins crash runs: ${JSON.stringify(summary)}`);
    // At least half the aimed runs were killed between the commit and the last removal (not after "removed").
    const aimedRuns = summary.filter((r) => r.aimed);
    expect(aimedRuns.filter((r) => r.killedAfter === "converted").length, JSON.stringify(aimedRuns)).toBeGreaterThanOrEqual(Math.ceil(aimedRuns.length / 2));
  }, Math.max(120_000, MIGRATE_RUNS * 15_000));
});
