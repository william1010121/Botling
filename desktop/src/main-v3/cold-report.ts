import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { DataDirLock } from "../core/store/data-dir-lock";
import { DEFAULT_TIMING, PluginHostClient, type HostCommand } from "../core/plugins/host-client";
import { PluginRegistry } from "../core/plugins/registry";
import { MemorySecretStore } from "../core/plugins/secrets";
import { materializeSnapshot, readPluginSnapshot, snapshotIntact } from "../core/plugins/snapshot";
import { openDb } from "../server/store/sqlite";
import { ownTableStream } from "../server/replica";
import { approvedReportRevision } from "../server/report-approval";

const name = "botling.report";
export class ReportRecoveryRequired extends Error {}

function requireClean(dbFile: string): void {
  for (const suffix of ["-wal", "-journal"]) {
    const stat = lstatSync(dbFile + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size !== 0)) throw new ReportRecoveryRequired();
  }
}

/** A closed profile is inspected under the same exclusive lock the daemon takes before opening SQLite. */
export async function coldReport(serverDir: string, builtIns: string, script: string,
  node: HostCommand, args: string[]): Promise<unknown> {
  const dbFile = join(serverDir, "server.db");
  if (!lstatSync(dbFile, { throwIfNoEntry: false })?.isFile()) throw new Error("Report profile unavailable.");
  const lock = new DataDirLock(serverDir, { app: "report CLI" });
  if (!lock.claim().ok) throw new ReportRecoveryRequired();
  let temp: string | undefined, client: PluginHostClient | undefined;
  try {
    requireClean(dbFile);
    const uri = pathToFileURL(dbFile);
    uri.searchParams.set("immutable", "1");
    function approved() {
      if (!lock.owns()) throw new ReportRecoveryRequired();
      requireClean(dbFile);
      const db = openDb(uri.href, { readOnly: true });
      try { return approvedReportRevision(db, ownTableStream(db)); } finally { db.close(); }
    }
    function readRegistry() {
      return new PluginRegistry(join(serverDir, "plugins"), join(serverDir, "plugins.json"), new MemorySecretStore(), builtIns);
    }
    const revision = approved();
    if (!revision || !/^[0-9a-f]{64}$/.test(revision)) throw new Error("Report is not approved.");
    const registry = readRegistry();
    const spec = registry.hostSpecs("").find(spec => spec.name === name);
    if (!spec?.dir || !registry.reportEnabledOnDisk() || !registry.acceptsMigratedInstall(name, revision)) throw new Error("Report installation unavailable.");
    const source = readPluginSnapshot(spec.dir);
    if (source.codeHash !== revision) throw new Error("Report installation changed.");
    temp = mkdtempSync(join(tmpdir(), "botling-report-"));
    const { dir } = materializeSnapshot(temp, revision, source.files);
    function checkCurrent() {
      const current = readRegistry();
      if (approved() !== revision || !current.reportEnabledOnDisk() || !current.acceptsMigratedInstall(name, revision)
        || !snapshotIntact(dir, revision!)) throw new Error("Report authority unavailable.");
    }
    client = new PluginHostClient(script, node, temp, () => {}, DEFAULT_TIMING, undefined, name);
    client.beforeRestart = () => client?.update([]);
    client.beforeLoad = checkCurrent;
    client.update([{ ...spec, dir, main: join(dir, relative(spec.dir, spec.main)), storageDir: temp }]);
    await client.whenLoaded(name, client.timing.load);
    checkCurrent();
    if (!client.runsReport()) throw new Error("Report renderer unavailable.");
    return await client.request("report.render", { args }, name, client.timing.call);
  } finally {
    try { await client?.shutdown(); }
    finally {
      try { if (temp) rmSync(temp, { recursive: true, force: true }); }
      finally { lock.release(); }
    }
  }
}
