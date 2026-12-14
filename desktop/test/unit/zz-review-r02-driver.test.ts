// @vitest-environment node
// Review only (never merged): the CS-03 batch for bot/remote-R02 (R02 review) in a private worktree copy, with the built out/ linked in for the real-build pack test
// so the other test files never see a mutant.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("mutation batch", async () => {
  const root = resolve(__dirname, "..", "..", "..");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r02-mut-")));
  const wt = join(base, "wt");
  execFileSync("git", ["worktree", "add", "--detach", wt, "HEAD"], { cwd: root });
  try {
    const deps = realpathSync(join(root, "desktop", "node_modules"));
    symlinkSync(deps, join(wt, "desktop", "node_modules"));
    if (!existsSync(join(wt, "Web", "node_modules"))) symlinkSync(deps, join(wt, "Web", "node_modules"));
    symlinkSync(realpathSync(join(root, "desktop", "out")), join(wt, "desktop", "out"));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST")));
    const out = join(base, "out");
    let text = "";
    const code = await new Promise<number | null>((done) => {
      const child = spawn("node", ["desktop/scripts/mutation/run.mjs", "desktop/test/unit/zz-r02-mutants.json", "--out", out, "--timeout", "300",
        "--test-cmd", "desktop/node_modules/.bin/vitest run --root desktop"], { cwd: wt, env });
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.stderr.on("data", (chunk) => { text += chunk; });
      child.on("close", (status) => done(status));
    });
    process.stdout.write(`\nMUTATION exit ${code}\n${text.slice(-8_000)}\n`);
    if (existsSync(join(out, "summary.md"))) process.stdout.write(`\nMUTATION SUMMARY\n${readFileSync(join(out, "summary.md"), "utf8")}\n`);
    expect([0, 1]).toContain(code);
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: root });
    rmSync(base, { recursive: true, force: true });
  }
}, 3_000_000);
