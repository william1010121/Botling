// The agent process groups this core started, kept on disk (like the Swift ChildProcessLedger).
// Agent CLIs run in their own process group so Stop can end the tree, which also means they do
// not die when the core does. If the core crashes, the next core start ends what the ledger names,
// checking each group leader's start time so a reused pid is never killed.
// On Windows an entry's id is the process id (there are no groups) and the tree is ended by parent
// links; the planned Job Object (KILL_ON_JOB_CLOSE) would end them with the core.
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic, withFileLock } from "../durable/atomic";
import { runPromise } from "../effect/runtime";
import { groupAlive, killTree, processAlive, processStartTime, signalGroup, systemDeps, type ProcessDeps } from "./kill-tree";

interface Entry { pgid: number; started: string; core: number }

const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 1;
const sameEntry = (a: Entry, b: Entry) => a.pgid === b.pgid && a.started === b.started && a.core === b.core;

export class ProcessLedger {
  private readonly confirming = new Map<number, Entry>();
  constructor(private file: string, private deps?: ProcessDeps) {}

  private read(): Entry[] {
    return existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Entry[]) : [];
  }

  private update(change: (entries: Entry[]) => Entry[]) {
    withFileLock(this.file, () => {
      const entries = this.read();
      writeFileAtomic(this.file, JSON.stringify(change(entries)));
    });
  }

  private absent(pgid: number): boolean {
    return !groupAlive(pgid, this.deps) && !processAlive(pgid, this.deps);
  }

  record(pgid: number) {
    if (!validPid(pgid)) return;
    const started = processStartTime(pgid, this.deps);
    if (!started) {
      if (!this.absent(pgid)) throw new Error("Cannot record a live process without its start time.");
      return;
    }
    this.update((entries) => [...entries.filter((entry) => entry.pgid !== pgid), { pgid, started, core: process.pid }]);
  }

  /** Every group it names (any core's): still the app's, so a leftover sweep leaves their members alone. */
  groups(): number[] {
    try { return this.read().map((entry) => entry.pgid); } catch { return []; }
  }

  forget(pgid: number) {
    if (!validPid(pgid)) return;
    const retained: Entry[] = [];
    this.update((entries) => entries.filter((entry) => {
      if (entry.pgid !== pgid || entry.core !== process.pid) return true;
      if (this.absent(pgid)) return false;
      retained.push(entry);
      return true;
    }));
    for (const entry of retained) this.confirm(entry);
  }

  /** Signals groups left by cores that are gone. Returns the pgids signalled. */
  endLeftovers(): number[] {
    if (!existsSync(this.file)) return [];
    const ended: number[] = [];
    const retained: Entry[] = [];
    const windows = (this.deps ?? systemDeps).platform === "win32";
    this.update((entries) => entries.filter((entry) => {
      const { core, pgid } = entry;
      if (!validPid(core) || !validPid(pgid) || typeof entry.started !== "string" || !entry.started) return true;
      if (core !== process.pid && processAlive(core, this.deps)) return true; // Another live core's.
      const leaderAlive = processAlive(pgid, this.deps);
      const started = leaderAlive ? processStartTime(pgid, this.deps) : null;
      // A reused PID proves the old group is gone. An unreadable live leader's
      // identity proves neither ownership nor exit.
      if (leaderAlive && started !== null && started !== entry.started) return false;
      if (this.absent(pgid)) return false;
      // POSIX reserves a process group's ID until its last member exits. When
      // the leader is absent, only signal the group (never a bare PID).
      if (started === entry.started || (!windows && !leaderAlive && !processAlive(pgid, this.deps))) {
        const signal = windows ? killTree : signalGroup;
        if (signal(pgid, "SIGKILL", this.deps)) ended.push(pgid);
        if (this.absent(pgid)) return false;
        retained.push(entry);
      }
      return true;
    }));
    for (const entry of retained) this.confirm(entry);
    return ended;
  }

  private confirm(entry: Entry): void {
    const current = this.confirming.get(entry.pgid);
    if (current && sameEntry(current, entry)) return;
    this.confirming.set(entry.pgid, entry);
    // The sync startup/forget API never waits for a child to exit. Keep its
    // durable row across the deadline and across a runtime or file-write error.
    void import("./supervision")
      .then(({ confirmLedgerExit }) => runPromise(confirmLedgerExit(
        () => this.absent(entry.pgid),
        () => this.update((entries) => this.absent(entry.pgid)
          ? entries.filter((candidate) => !sameEntry(candidate, entry))
          : entries),
      )))
      .catch(() => undefined)
      .finally(() => {
        if (this.confirming.get(entry.pgid) === entry) this.confirming.delete(entry.pgid);
      });
  }
}
