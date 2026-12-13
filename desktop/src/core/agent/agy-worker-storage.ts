import { lstatSync, lutimesSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { WorkerLedgerRecord } from "../worker-core";
import { openStore, closeStore } from "../store-open";

const DAY = 86_400_000;
export const AGY_WORKER_RETENTION_MS = 14 * DAY;
const EXITED = ".botling-exited";
const valid = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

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

function checkpoint(home: string, sweep: boolean) {
  const dir = directory(join(directory(join(home, "antigravity-acp")), "conversations"));
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".db")) continue;
    const file = join(dir, name);
    try {
      if (sweep && !lstatSync(file + "-wal", { throwIfNoEntry: false })?.size) continue;
      // SQLite opens its own sidecars. Refuse special files, symlinks and hard links.
      const before = lstatSync(file);
      if (!before.isFile() || before.nlink !== 1 || realpathSync.native(file) !== file) continue;
      const safe = ["-wal", "-shm", "-journal"].every(suffix => {
        const path = file + suffix;
        const st = lstatSync(path, { throwIfNoEntry: false });
        return !st || (st.isFile() && st.nlink === 1 && realpathSync.native(path) === path);
      });
      if (!safe) continue;
      closeStore(openStore(file, { pragmas: ["wal_checkpoint(TRUNCATE)"] }));
      // agy-usage-db uses mtime for missing timestamps and to pick the newest conversation.
      const after = lstatSync(file);
      if (after.mtimeMs !== before.mtimeMs && after.dev === before.dev && after.ino === before.ino
          && after.nlink === 1 && realpathSync.native(file) === file) {
        lutimesSync(file, after.atimeMs / 1000, before.mtimeMs / 1000);
      }
    } catch { continue; /* busy, unreadable or corrupt */ }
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

/** A resumed run must earn its own exit marker. New workers have no home yet. */
export function agyWorkerStarting(path: string, id: string) {
  try { rmdirSync(join(workerHome(path, id), EXITED)); } catch { return; }
}

function maintain(home: string, sweep: boolean) {
  const marker = join(home, EXITED);
  try {
    if (!lstatSync(marker, { throwIfNoEntry: false })) mkdirSync(marker, { mode: 0o700 });
  } finally {
    checkpoint(home, sweep);
  }
}

/** Called only after confirmation. A missing ledger row on its own never proves exit. */
export function agyWorkerExited(path: string, id: string) {
  try { maintain(workerHome(path, id), false); }
  catch { return; /* never affect the report */ }
}

// Remove only regenerable files. Never follow links or unlink SQLite state, even
// in a cache. Leave an unexpected tree intact at that node.
function prune(path: string) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isDirectory()) {
    for (const name of readdirSync(directory(path))) prune(join(path, name));
    if (!readdirSync(directory(path)).length) rmdirSync(path);
  } else if (st.isFile() && !/(?:\.db|-wal|-shm|-journal)$/i.test(path) && realpathSync.native(path) === path) {
    unlinkSync(path);
  }
}

function retire(home: string) {
  const marker = directory(join(home, EXITED));
  const cutoff = Date.now() - AGY_WORKER_RETENTION_MS;
  if (Math.max(lstatSync(marker).mtimeMs, lstatSync(home).mtimeMs) >= cutoff) return;
  const acp = join(home, "antigravity-acp");
  if (lstatSync(acp, { throwIfNoEntry: false })) {
    directory(acp);
    // Keep conversations for agyUsageInProfiles/agyWorkerUsage, brain artifacts
    // and acp_token.json (other profiles may need it to sign in).
    for (const name of ["cache", "log", "crashes", "builtin", "settings.json", "trusted_workspaces.json"]) prune(join(acp, name));
    if (!readdirSync(acp).length) rmdirSync(acp);
  }
  prune(join(home, "config"));
  rmdirSync(marker);
  if (!readdirSync(home).length) rmdirSync(home);
}

type WorkerView = Pick<WorkerLedgerRecord, "adapter" | "status" | "cleanup" | "recovery" | "endedAt">;
interface WorkerIndex {
  /** Every member of the profile, including other coordinators hosting ACP workers. */
  books(profile: string): readonly ReadonlyMap<string, WorkerView>[] | undefined;
  registered(profile: string, id: string): boolean;
}

// One worker per tick. Re-read the live books at the point of use. Even a
// completed worker can take a follow-up for as long as its ledger retains it.
function* sweep(dataDir: string, index: WorkerIndex) {
  for (const profile of readdirSync(directory(join(realpathSync.native(dataDir), "agy-acp")))) {
    try {
      const root = workersRoot(dataDir, profile);
      for (const id of readdirSync(root)) {
        if (!valid(id)) continue;
        yield;
        try {
          const books = index.books(profile);
          if (!books?.length || workersRoot(dataDir, profile) !== root) continue;
          const home = directory(join(root, id));
          const refs = books.flatMap(book => book.get(id) ?? []);
          if (refs.length) {
            const ended = refs.every(r => r.adapter === "agy-acp" && r.endedAt && !r.cleanup && !r.recovery
              && ["done", "failed", "stopped"].includes(r.status));
            if (ended) maintain(home, true);
          } else if (index.registered(profile, id) === false && !lstatSync(join(dirname(root), "workers.json"), { throwIfNoEntry: false })) {
            retire(home);
          }
        } catch { continue; /* unknown state, missing exit marker or unsafe worker: leave it */ }
      }
    } catch { continue; /* missing or redirected workers root */ }
  }
}

const clocks = new WeakMap<object, NodeJS.Timeout>();

export function startAgyWorkerMaintenance(owner: object, dataDir: string, index: WorkerIndex) {
  stopAgyWorkerMaintenance(owner);
  let scan: Generator<void> | undefined;
  function schedule(delay: number) {
    clocks.set(owner, setTimeout(() => {
      try {
        scan ??= sweep(dataDir, index);
        if (!scan.next().done) return schedule(10);
        scan = undefined;
      } catch { scan = undefined; /* no profiles yet */ }
      schedule(DAY);
    }, delay).unref());
  }
  schedule(60_000);
}

export function stopAgyWorkerMaintenance(owner: object) {
  clearTimeout(clocks.get(owner));
  clocks.delete(owner);
}
