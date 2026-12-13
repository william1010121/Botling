import { lstatSync, lutimesSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { debuglog } from "node:util";
import { z } from "zod";
import { ENGINES } from "../heads";
import { groupAlive, processAlive } from "../process/kill-tree";
import { stateFile } from "../state-file";
import type { WorkerLedgerRecord } from "../worker-core";
import { openStore, closeStore } from "../store-open";

const DAY = 86_400_000;
export const AGY_WORKER_RETENTION_MS = 14 * DAY;
export const AGY_EXIT_WAL_LIMIT = 32 * 1024 * 1024;
const PRUNE_UNREFERENCED_BRAIN = true;
const INVENTORY_LIMIT = 32 * 1024 * 1024;
const EXITED = ".botling-exited";
const valid = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);
const debug = debuglog("botling-agy-storage");
function failed(action: string, error: unknown) {
  // Do not log raw filesystem or SQLite errors: they can contain private paths.
  const code = (error as NodeJS.ErrnoException | null)?.code;
  debug("%s failed (%s)", action, code && valid(code) ? code : "unavailable");
}

type Counts = { checkpointed: number; busy: number; unsafe: number; retired: number };

// Anchor at the configured data directory (which can itself have a /var alias).
// Reject redirects even at agy-acp, the profile and workers, not just at the leaf.
function directory(path: string) {
  if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== path) throw Error("Unexpected ACP directory");
  return path;
}

function workersRoot(dataDir: string, profile: string) {
  if (!valid(profile)) throw Error("Invalid ACP profile");
  const root = directory(join(realpathSync.native(dataDir), "agy-acp"));
  return directory(join(directory(join(root, profile)), "workers"));
}

function checkpoint(home: string, counts?: Counts) {
  const acp = join(home, "antigravity-acp");
  if (!lstatSync(acp, { throwIfNoEntry: false })) return;
  const dir = join(directory(acp), "conversations");
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  for (const name of readdirSync(directory(dir))) {
    if (!name.endsWith(".db")) continue;
    const file = join(dir, name);
    try {
      const bytes = lstatSync(file + "-wal", { throwIfNoEntry: false })?.size;
      if (!bytes || (!counts && bytes >= AGY_EXIT_WAL_LIMIT)) continue;
      // SQLite opens its own sidecars. Refuse special files, symlinks and hard links.
      const before = lstatSync(file);
      if (!before.isFile() || before.nlink !== 1 || realpathSync.native(file) !== file) throw Error("Unsafe database");
      const safe = ["-wal", "-shm", "-journal"].every(suffix => {
        const path = file + suffix;
        const st = lstatSync(path, { throwIfNoEntry: false });
        return !st || (st.isFile() && st.nlink === 1 && realpathSync.native(path) === path);
      });
      if (!safe) throw Error("Unsafe sidecar");
      // Node exposes no dirfd-relative SQLite open. A concurrent external writer
      // could still replace an ancestor between these checks and SQLite's open.
      const db = openStore(file);
      try {
        const result = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number; log: number };
        if (result.busy) {
          if (counts) counts.busy++;
          debug("checkpoint busy");
        } else if (counts && result.log === 0) counts.checkpointed++;
      } finally { closeStore(db); }
      // agy-usage-db uses mtime for missing timestamps and to pick the newest conversation.
      const after = lstatSync(file);
      if (after.mtimeMs !== before.mtimeMs && after.dev === before.dev && after.ino === before.ino
          && after.nlink === 1 && realpathSync.native(file) === file) {
        lutimesSync(file, after.atimeMs / 1000, before.mtimeMs / 1000);
      }
    } catch (error) {
      if (counts) counts.unsafe++;
      failed("checkpoint", error);
    }
  }
}

function workerHome(path: string, id: string) {
  if (!valid(id) || basename(path) !== id) throw Error("Invalid worker id");
  const profile = dirname(dirname(path));
  const root = workersRoot(dirname(dirname(profile)), basename(profile));
  const home = directory(join(root, id));
  if (realpathSync.native(path) !== home) throw Error("Unexpected worker path");
  return home;
}

// Worker IDs are UUIDs. Retain the registration even when the bot disappears
// during shutdown, until the adapter confirms its entire tree has exited.
const running = new Set<string>();

export function agyWorkerStarting(path: string, id: string) {
  running.add(id);
  try {
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const marker = join(workerHome(path, id), EXITED);
      if (lstatSync(marker, { throwIfNoEntry: false })) rmdirSync(marker);
    }
  } catch (error) { failed("clear exit marker", error); }
}

/** Called only after confirmation. Record the end even if a large WAL has to wait. */
export function agyWorkerExited(path: string, id: string) {
  running.delete(id);
  try {
    const home = workerHome(path, id);
    const marker = join(home, EXITED);
    try {
      if (!lstatSync(marker, { throwIfNoEntry: false })) mkdirSync(marker, { mode: 0o700 });
    } catch (error) { failed("record exit", error); }
    checkpoint(home);
  } catch (error) { failed("exit maintenance", error); }
}

// A worker from before exit markers existed may still have recent activity
// deep in its tree. Inspect even preserved files and refuse links and devices.
function expired(path: string, cutoff: number): boolean {
  const st = lstatSync(path);
  if (st.mtimeMs >= cutoff) return false;
  if (st.isFile()) return true;
  return readdirSync(directory(path)).every(name => expired(join(path, name), cutoff));
}

function prune(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory()) {
    for (const name of readdirSync(directory(path))) prune(join(path, name));
    if (!readdirSync(directory(path)).length) rmdirSync(path);
  } else if (st.isFile() && !/(?:\.db|-wal|-shm|-journal)$/i.test(path) && realpathSync.native(path) === path) {
    // Node has no unlinkat(dirfd, ...). A concurrent ancestor swap can still
    // race this final realpath check and the path-based unlink/rmdir.
    unlinkSync(path);
  }
}

function retire(home: string) {
  if (!expired(home, Date.now() - AGY_WORKER_RETENTION_MS)) return false;
  const acp = join(home, "antigravity-acp");
  const targets = [join(home, "config"), join(home, EXITED)];
  if (lstatSync(acp, { throwIfNoEntry: false })) {
    directory(acp);
    // Keep conversations for usage and acp_token.json for other profiles.
    for (const name of ["cache", "log", "crashes", "builtin", "settings.json", "trusted_workspaces.json"]) targets.push(join(acp, name));
    if (PRUNE_UNREFERENCED_BRAIN) targets.push(join(acp, "brain"));
  }
  const present = targets.filter(path => lstatSync(path, { throwIfNoEntry: false }));
  for (const path of present) prune(path);
  if (lstatSync(acp, { throwIfNoEntry: false }) && !readdirSync(directory(acp)).length) rmdirSync(acp);
  if (!readdirSync(directory(home)).length) { rmdirSync(home); return true; }
  return present.some(path => !lstatSync(path, { throwIfNoEntry: false }));
}

type WorkerView = Pick<WorkerLedgerRecord, "adapter" | "status" | "cleanup" | "recovery" | "endedAt">;
interface WorkerIndex {
  /** Every member of the profile, including other coordinators hosting ACP workers. */
  books(profile: string): readonly ReadonlyMap<string, WorkerView>[] | undefined;
  registered(profile: string, id: string): boolean;
  storeDir?(profile: string): string | undefined;
  log(line: string): void;
}

const ledger = z.object({ version: z.literal(3), records: z.array(z.object({ id: z.string().min(1) })) });
const children = z.array(z.object({ core: z.number().int().positive(), pgid: z.number().int().gt(1) }));

// Deleted bots and inactive partners may still have a ledger. Never use
// WorkerLedger.load here: its recovery fallback turns unreadable into empty.
// Cache only for this sweep, rechecking identity on each worker tick.
function diskGuards(dataDir: string) {
  const cache = new Map<string, { stamp: string; ids: Set<string> }>();
  function read(path: string, decode: (size: number) => Set<string>) {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isFile() || st.size > INVENTORY_LIMIT) throw Error("Invalid worker inventory");
    const stamp = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
    const hit = cache.get(path);
    if (hit?.stamp === stamp) return hit.ids;
    const ids = decode(st.size);
    cache.set(path, { stamp, ids });
    return ids;
  }
  const fallback = (): never => { throw Error("Unreadable worker inventory"); };
  return (store: string, id: string) => {
    for (const dir of [store, ...ENGINES.map(engine => join(store, "partner-" + engine))]) {
      const path = join(dir, "worker-ledger.json");
      const ids = read(path, maxBytes => {
        const value = stateFile<z.infer<typeof ledger>>({ path, dataDir, maxBytes, schema: ledger, onCorrupt: "fallback", fallback }).read();
        return new Set(value.records.map(record => record.id));
      });
      if (ids?.has(id)) return false;
    }
    // children.json carries no worker id. During a hot swap or crash recovery
    // defer retirement if another core still owns any unaccounted-for group.
    const path = join(dataDir, "children.json");
    const other = read(path, maxBytes => {
      const entries = stateFile<z.infer<typeof children>>({ path, dataDir, maxBytes, schema: children, onCorrupt: "fallback", fallback }).read();
      return new Set(entries.filter(e => e.core !== process.pid && (groupAlive(e.pgid) || processAlive(e.pgid))).map(e => String(e.pgid)));
    });
    return !other?.size;
  };
}

// One worker per tick. Re-read the live books at the point of use. Even a
// completed worker can take a follow-up for as long as its ledger retains it.
function* sweep(dataDir: string, index: WorkerIndex, counts: Counts) {
  const clear = diskGuards(dataDir);
  const profiles = join(realpathSync.native(dataDir), "agy-acp");
  if (!lstatSync(profiles, { throwIfNoEntry: false })) return;
  for (const profile of readdirSync(directory(profiles))) {
    try {
      if (!valid(profile) || !lstatSync(join(directory(join(profiles, profile)), "workers"), { throwIfNoEntry: false })) continue;
      const root = workersRoot(dataDir, profile);
      for (const id of readdirSync(root)) {
        if (!valid(id)) continue;
        yield;
        try {
          const books = index.books(profile) ?? [];
          if (running.has(id) || workersRoot(dataDir, profile) !== root) continue;
          const home = directory(join(root, id));
          const refs = books.flatMap(book => book.get(id) ?? []);
          if (refs.length) {
            const ended = refs.every(r => r.adapter === "agy-acp" && r.endedAt && !r.cleanup && !r.recovery
              && ["done", "failed", "stopped"].includes(r.status));
            if (ended) checkpoint(home, counts);
          } else if (index.registered(profile, id) === false && !lstatSync(join(dirname(root), "workers.json"), { throwIfNoEntry: false })) {
            const store = index.storeDir?.(profile) ?? join(dataDir, "projects", profile);
            if (clear(store, id) && retire(home)) counts.retired++;
          }
        } catch (error) { counts.unsafe++; failed("worker sweep", error); }
      }
    } catch (error) { counts.unsafe++; failed("profile sweep", error); }
  }
}

const clocks = new WeakMap<object, NodeJS.Timeout>();

export function startAgyWorkerMaintenance(owner: object, dataDir: string, index: WorkerIndex) {
  stopAgyWorkerMaintenance(owner);
  let scan: Generator<void> | undefined;
  let counts: Counts;
  function schedule(delay: number) {
    clocks.set(owner, setTimeout(() => {
      if (!scan) {
        counts = { checkpointed: 0, busy: 0, unsafe: 0, retired: 0 };
        scan = sweep(dataDir, index, counts);
      }
      try {
        if (!scan.next().done) return schedule(10);
      } catch (error) { counts.unsafe++; failed("sweep", error); }
      scan = undefined;
      schedule(DAY);
      try {
        index.log(`agy worker sweep: checkpointed=${counts.checkpointed} skipped_busy=${counts.busy} skipped_unsafe=${counts.unsafe} retired=${counts.retired}`);
      } catch (error) { failed("sweep summary", error); }
    }, delay).unref());
  }
  schedule(60_000);
}

export function stopAgyWorkerMaintenance(owner: object) {
  clearTimeout(clocks.get(owner));
  clocks.delete(owner);
}
