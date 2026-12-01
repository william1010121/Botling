import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, rmSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Bot } from "../bot";

// Project only the fields needed to retire a v1 run. Plans and step output can contain private data.
const retiredLedger = z.object({
  version: z.literal(1),
  entries: z.array(z.object({
    owner: z.string().min(1),
    run: z.object({
      id: z.string().uuid(),
      state: z.enum(["ready", "running", "cancelling", "done", "failed", "cancelled", "denied", "expired"]),
    }),
  })),
});

const sameFile = (expected: Stats, current: Stats) =>
  current.isFile() && expected.dev === current.dev && expected.ino === current.ino &&
  expected.size === current.size && expected.mtimeMs === current.mtimeMs;

export function retirePipelines(dataDir: string, bots: ReadonlyMap<string, Pick<Bot, "readOnly" | "lines" | "appNotice">>): void {
  const file = join(dataDir, "pipelines.json");
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile()) throw new Error("Expected a regular pipeline ledger.");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFile(before, fstatSync(fd))) throw new Error("The pipeline ledger changed during startup.");
    const raw = readFileSync(fd, "utf8");
    const { entries } = retiredLedger.parse(JSON.parse(raw));
    for (const { owner, run } of entries) {
      if (run.state !== "running" && run.state !== "cancelling") continue;
      const bot = bots.get(owner);
      if (!bot) continue;
      if (bot.readOnly) throw new Error("The pipeline owner's chat is read-only.");
      const key = `retired-pipeline:${run.id.toLowerCase()}`;
      // appNotice saves chat synchronously. The marker survives a retry after a partial migration.
      if (!bot.lines().some(line => line.moveNotice === key)) {
        bot.appNotice(`Pipeline ${run.id} was stopped during the upgrade to Workflow. Use /workflow to start again.`,
          undefined, undefined, { moveNotice: key });
      }
    }
    if (!sameFile(before, lstatSync(file))) throw new Error("The pipeline ledger changed during startup.");
    // rm removes any symlink as a link, including symlinked entries inside the worker directory.
    rmSync(join(dataDir, "pipeline-workers"), { recursive: true, force: true });
    if (!sameFile(before, lstatSync(file))) throw new Error("The pipeline ledger changed during startup.");
    unlinkSync(file);
  } finally {
    closeSync(fd);
  }
}
