// Settings → Engine setup's "update Claude Code": the official `claude update`, run on the very executable Botling
// starts its bots with, and only when the user asks. An install it cannot keep on that path is refused, never
// replaced by another way of installing.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import type { ClaudeUpdate, ClaudeUpdateBlock } from "../contract/doctor";
import { childEnvironment } from "./agent/runner";
import { cliVersion, compareVersions, DOCTOR_TIMEOUT_MS, locateExecutable, runCommand } from "./doctor";
import { endTree, processTreeAdapter, type TreeHandle } from "./process/tree";

export const CLAUDE_UPDATE_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_KEPT = 8_192;
/** What `claude update` (2.1.354) says when its channel has nothing newer than the version that runs. */
const NOTHING_NEWER = /Claude Code is up to date|which is newer than/;

/** Why `claude update` must not be run on `path` (null: Anthropic's native installer or npm, which it updates). */
export function claudeUpdateBlock(path: string, home = homedir()): ClaudeUpdateBlock | null {
  try {
    const real = realpathSync.native(path);
    if (/[\\/](Caskroom|Cellar)[\\/]/.test(real)) return "homebrew";
    if (/[\\/]node_modules[\\/]@anthropic-ai[\\/]claude-code[\\/]/.test(real)) return null;
    return real.startsWith(join(realpathSync.native(home), ".local/share/claude/versions") + sep) ? null : "other";
  } catch { return "other"; }
}

/** The last line the command printed, without colour codes or control characters. */
const lastLine = (output: string): string | null =>
  output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map(line => line.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ").trim()).filter(Boolean).at(-1)?.slice(0, 300) ?? null;

export interface ClaudeUpdaterOptions { locate?: () => string | null; home?: string; timeoutMs?: number }

export function claudeUpdater(options: ClaudeUpdaterOptions = {}): () => Promise<ClaudeUpdate> {
  const locate = options.locate ?? (() => locateExecutable(process.env.BOTLING_CLAUDE_PATH ?? "claude"));
  const versionOf = async (path: string) => {
    const result = await runCommand(path, ["--version"], DOCTOR_TIMEOUT_MS);
    return result && !result.timedOut ? cliVersion(result.output) : null;
  };
  // An update that outlived its time limit: no second one starts until its process group is confirmed gone.
  let stuck: TreeHandle | null = null;
  return async () => {
    let from: string | null = null;
    const failed = (reason: NonNullable<ClaudeUpdate["reason"]>, detail: string | null = null): ClaudeUpdate => ({ state: "failed", from, to: null, reason, detail });
    if (stuck && !(await endTree(stuck))) return failed("timeout");
    stuck = null;
    const path = locate();
    if (!path) return failed("notFound");
    const block = claudeUpdateBlock(path, options.home);
    if (block) return failed(block);
    from = await versionOf(path);
    if (!from) return failed("noVersion");

    const env = childEnvironment({ NO_COLOR: "1" });
    env.PATH = [dirname(path), env.PATH ?? ""].join(delimiter); // npm installs: the npm beside that claude
    const proc = processTreeAdapter().spawn(path, ["update"], { env, cwd: options.home ?? homedir() });
    let output = "";
    const keep = (chunk: string) => { output = (output + chunk).slice(-OUTPUT_KEPT); };
    // Each stream decodes on its own, across its chunks.
    proc.child.stdout.setEncoding("utf8");
    proc.child.stderr.setEncoding("utf8");
    proc.child.stdout.on("data", keep);
    proc.child.stderr.on("data", keep);
    proc.child.stdin.on("error", () => {});
    proc.child.stdin.end();
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([
      new Promise<{ code: number | null } | { error: Error }>(resolve => {
        proc.child.once("error", error => resolve({ error }));
        proc.child.once("close", code => resolve({ code }));
      }),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.timeoutMs ?? CLAUDE_UPDATE_TIMEOUT_MS); }),
    ]);
    clearTimeout(timer);
    if (!ended) {
      const tree: TreeHandle = { terminate: graceMs => proc.terminate(graceMs === undefined ? {} : { graceMs }), gone: () => proc.gone?.() };
      if (!(await endTree(tree))) stuck = tree;
      return failed("timeout", lastLine(output));
    }
    if ("error" in ended) return failed("exit", lastLine(ended.error.message));
    if (ended.code !== 0) return failed("exit", lastLine(output));
    // Read back from the path Botling resolves now: an update that went to some other install leaves this one as it was.
    const after = locate();
    const to = after ? await versionOf(after) : null;
    if (!to) return failed("noVersion", lastLine(output));
    if (to === from && NOTHING_NEWER.test(output)) return { state: "done", from, to, reason: null, detail: null };
    if (compareVersions(to, from) <= 0) return failed("unchanged", lastLine(output));
    return { state: "done", from, to, reason: null, detail: null };
  };
}
