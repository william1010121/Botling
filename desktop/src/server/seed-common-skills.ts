import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HILLCLIMB_SKILL } from "../core/plugins/engine-skills";
import type { StartContext } from "./botlingd-start-context";

const migration = `common-skills.seeded.${HILLCLIMB_SKILL}`;
const skillFile = "SKILL.md";

/** Called under the data-dir lock, before Core exposes the shared skill list. */
export async function seedCommonSkills({ options, paths, store, log }: Pick<StartContext, "options" | "paths" | "store" | "log">, resourcesPath = process.resourcesPath) {
  try {
    if (store.meta(migration) !== undefined) return;
    const resources = options.packaged ? resourcesPath : options.outDir;
    if (!resources) return;
    const source = join(resources, "common-skills", HILLCLIMB_SKILL, skillFile);
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) return;
    seedHillclimb(paths.dataDir, readFileSync(source));
    // Seed only once, so removing it from Settings stays in effect across restarts.
    await store.submit(tx => {
      tx.prepare("INSERT INTO meta (key, value) VALUES (?, '1')").run(migration);
    });
  } catch (error) {
    log(`common-skills: could not seed ${HILLCLIMB_SKILL} (${(error as NodeJS.ErrnoException).code ?? "unexpected folder"})`);
  }
}

function seedHillclimb(dataDir: string, content: Buffer) {
  const common = join(realpathSync.native(dataDir), "common-skills");
  const existing = lstatSync(common, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw new Error("Unexpected common skills folder");
  mkdirSync(common, { recursive: true, mode: 0o700 });
  const parent = lstatSync(common);
  const checkParent = () => {
    const current = lstatSync(common);
    if (!current.isDirectory() || current.dev !== parent.dev || current.ino !== parent.ino || realpathSync.native(common) !== common) {
      throw new Error("Unexpected common skills folder");
    }
  };
  checkParent();
  const target = join(common, HILLCLIMB_SKILL);
  if (lstatSync(target, { throwIfNoEntry: false })) return;
  const stage = mkdtempSync(join(common, ".seed-"));
  const staged = join(stage, skillFile);
  const fd = openSync(staged, "wx", 0o600);
  const opened = fstatSync(fd);
  const checkStage = () => {
    checkParent();
    const entry = lstatSync(staged);
    if (!opened.isFile() || !entry.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) {
      throw new Error("Unexpected staging file");
    }
  };
  try {
    checkStage();
    writeFileSync(fd, content);
    checkStage();
    // Reserve the directory without replacing any entry and publish the complete file without clobbering.
    try { mkdirSync(target, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return; throw error; }
    const reserved = lstatSync(target);
    if (!reserved.isDirectory() || realpathSync.native(target) !== target) throw new Error("Unexpected skill folder");
    try { linkSync(staged, join(target, skillFile)); }
    catch (error) {
      const current = lstatSync(target, { throwIfNoEntry: false });
      if (current?.dev === reserved.dev && current.ino === reserved.ino) {
        try { rmdirSync(target); } catch { /* keep any contents added by the owner */ }
      }
      throw error;
    }
  } finally {
    closeSync(fd);
    checkStage();
    unlinkSync(staged);
    rmdirSync(stage);
  }
}
