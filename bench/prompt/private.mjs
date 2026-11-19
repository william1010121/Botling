// Where the bench's private files go (docs: README.md). The cases and the runs hold excerpts of private chats, so they live in
// `bench/prompt/data/` (ignored by git) and nothing here writes a file git would pick up.

import { existsSync, mkdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The folder of private cases and results. */
export const DATA_DIR = join(resolve(fileURLToPath(new URL(".", import.meta.url))), "data");

/**
 * Throws unless `file` is somewhere git ignores, or outside any git work tree. Fails closed: a git that cannot be asked, or an
 * answer that is not "ignored" inside a work tree, refuses. `file` need not exist yet.
 */
export function assertPrivate(file) {
  const target = resolve(file);
  let cwd = dirname(target);
  while (!existsSync(cwd) && dirname(cwd) !== cwd) cwd = dirname(cwd);
  const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
  const ignored = git("check-ignore", "-q", "--", target);
  if (ignored.error) throw new Error(`cannot tell whether ${target} is ignored by git (${ignored.error.message}): refusing to write private chat text there`);
  if (ignored.status === 0) return target;
  const inside = git("rev-parse", "--is-inside-work-tree");
  if (inside.error) throw new Error(`cannot tell whether ${target} is in a git work tree (${inside.error.message}): refusing to write private chat text there`);
  if (inside.status !== 0 && inside.status !== 128) throw new Error(`git failed (exit ${inside.status}) for ${target}: refusing to write private chat text there`);
  if (inside.status === 0 && inside.stdout.trim() === "true") throw new Error(`${target} is not ignored by git: the bench's cases and results hold private chat text; use bench/prompt/data/ (ignored) or a folder outside the repo`);
  return target;
}

/** `assertPrivate`, then the folder of `file` is made. */
export function privateFile(file) {
  const target = assertPrivate(file);
  mkdirSync(dirname(target), { recursive: true });
  return target;
}
