// The component library's first `hasPrevious` fill asks git about the whole library at once. Its answers must equal the
// per-component ones, on a real repository.
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ComponentLibrary } from "../../src/core/components/library";
import { LibraryGit, locateGit } from "../../src/core/maintainer-library";
import { tempDir } from "../helpers";

const ROOT = "ccb-components/components";

/** A library repo, and a `git` that notes each run in a file. */
function repo() {
  const folder = tempDir("library-batch");
  const git = locateGit()!;
  const log = join(tempDir("library-batch-git"), "runs");
  const counting = join(tempDir("library-batch-bin"), "git");
  writeFileSync(counting, `#!/bin/sh\necho run >> '${log}'\nexec '${git}' "$@"\n`);
  chmodSync(counting, 0o755);
  writeFileSync(log, "");
  const run = (...args: string[]) => execFileSync(git, ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { cwd: folder, stdio: "pipe" });
  const write = (name: string, words: string, file = "template.html") => {
    mkdirSync(join(folder, ROOT, name), { recursive: true });
    writeFileSync(join(folder, ROOT, name, file), words);
  };
  const commit = () => { run("add", "-A"); run("commit", "-q", "--allow-empty", "-m", "c"); };
  run("init", "-q");
  const names = () => new ComponentLibrary(() => [join(folder, ROOT)]).names;
  const runs = () => readFileSync(log, "utf8").split("\n").filter(Boolean).length;
  return { folder, counting, run, write, commit, names, runs, reset: () => writeFileSync(log, "") };
}

/** Every component's answer from the batch equals its own; answers as `name: answer`. */
function compare(r: ReturnType<typeof repo>, names = r.names()) {
  const git = new LibraryGit(r.folder);
  const paths = names.map((name) => `${ROOT}/${name}`);
  const each = Object.fromEntries(paths.map((path, i) => [names[i]!, git.hasPrevious(path)]));
  const batch = git.hasPreviousAll(paths);
  expect(batch).not.toBeNull();
  expect(Object.fromEntries(paths.map((path, i) => [names[i]!, batch!.get(path)]))).toEqual(each);
  return each;
}

describe("LibraryGit.hasPreviousAll", () => {
  it("equals the per-path answers: one commit, two, uncommitted, untracked, staged, deleted, renamed, odd names", () => {
    const r = repo();
    for (const name of ["one", "one-edited", "one-added", "one-staged", "one-deleted", "two", "old-name", "圖表 卡", "one-longer"]) r.write(name, "v1");
    r.write("one-deleted", "about", "about.md");
    r.commit();
    r.write("two", "v2");
    r.write("one-longer", "v2");
    r.commit();
    r.run("mv", `${ROOT}/old-name`, `${ROOT}/new-name`);
    r.commit();
    r.write("one-edited", "v2");
    r.write("one-added", "new file", "extra.js");
    r.write("one-staged", "v2");
    r.run("add", `${ROOT}/one-staged`);
    rmSync(join(r.folder, ROOT, "one-deleted", "about.md"));
    r.write("untracked", "v1");
    expect(compare(r)).toEqual({
      one: false, "one-edited": true, "one-added": true, "one-staged": true, "one-deleted": true, two: true,
      "new-name": false, "圖表 卡": false, "one-longer": true, untracked: false,
    });
    // A staged rename of a committed component, and the name it left.
    r.run("mv", `${ROOT}/one`, `${ROOT}/moved`);
    compare(r, [...r.names(), "one"]);
  });

  it("equals them when git is set not to list the first commit's files", () => {
    const r = repo();
    r.write("two", "v1");
    r.commit();
    r.write("two", "v2");
    r.commit();
    r.run("config", "log.showroot", "false");
    expect(compare(r)).toEqual({ two: true });
  });

  it("equals them on an empty repository and one with no commit for any component", () => {
    const r = repo();
    r.write("a", "v1");
    const git = new LibraryGit(r.folder);
    expect(git.hasPreviousAll([`${ROOT}/a`])?.get(`${ROOT}/a`) ?? git.hasPrevious(`${ROOT}/a`)).toBe(false);
  });

  it("gives no answer for a history with merges, whose per-path history git simplifies", () => {
    const r = repo();
    r.write("dropped", "v1");
    r.write("merged", "v1");
    r.commit();
    r.run("checkout", "-q", "-b", "side");
    r.write("dropped", "side");
    r.commit();
    r.run("checkout", "-q", "-");
    r.write("merged", "v2");
    r.commit();
    r.run("merge", "-q", "-s", "ours", "-m", "keep ours", "side");
    const git = new LibraryGit(r.folder);
    // The side's change was thrown away: the component has one version, though a commit of the history touched it.
    expect(git.hasPrevious(`${ROOT}/dropped`)).toBe(false);
    expect(git.hasPreviousAll([`${ROOT}/dropped`, `${ROOT}/merged`])).toBeNull();
    const library = new ComponentLibrary(() => [join(r.folder, ROOT)]);
    library.git = git;
    expect([library.hasPrevious("dropped"), library.hasPrevious("merged")]).toEqual([false, true]);
  });
});

describe("ComponentLibrary's first fill", () => {
  it("runs git twice for the whole library, then only for what changed", () => {
    const r = repo();
    const names = ["a", "b", "c", "d", "e"];
    for (const name of names) r.write(name, "v1");
    r.commit();
    r.write("b", "v2");
    r.commit();
    r.write("c", "v2");
    const library = new ComponentLibrary(() => [join(r.folder, ROOT)]);
    library.git = new LibraryGit(r.folder, r.counting);
    expect(names.map((name) => library.info(name)!.hasPrevious)).toEqual([false, true, true, false, false]);
    expect(r.runs()).toBe(2);
    r.reset();
    appendFileSync(join(r.folder, ROOT, "a", "about.md"), "A\n");
    library.rescan();
    expect(names.map((name) => library.info(name)!.hasPrevious)).toEqual([true, true, true, false, false]);
    expect(r.runs()).toBe(2); // `a` alone: its log and status
    r.reset();
    library.forgetHistory();
    names.forEach((name) => library.info(name));
    expect(r.runs()).toBe(2);
  });
});
