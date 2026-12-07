// The fixed mutation harness appends workspace-relative test paths.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

if (!existsSync("desktop/out/notes/launch.mjs")) {
  console.error("Build the desktop Note extension before testing its MCP tools.");
  process.exit(126);
}
const tests = process.argv.slice(2);
let failed = false;
for (const [dir, args] of [["desktop", ["exec", "--", "vitest", "run"]], ["core-v5", ["test", "--"]]]) {
  const files = tests.filter((test) => test.startsWith(dir + "/")).map((test) => test.slice(dir.length + 1));
  const result = spawnSync("npm", [...args, ...files], { cwd: dir, stdio: "inherit" });
  if (result.status !== 0 && result.status !== 1) process.exit(126);
  failed ||= result.status === 1;
}
process.exitCode = failed ? 1 : 0;
