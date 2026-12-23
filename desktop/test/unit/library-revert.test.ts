// "Revert to the previous version" of a library component: a git step that fails leaves the folder as it was, with
// what was not committed.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LibraryGit } from "../../src/core/maintainer-library";
import { tempDir } from "../helpers";

function library(git: (folder: string) => LibraryGit = (folder) => new LibraryGit(folder)) {
  const folder = tempDir("library-revert");
  const file = join(folder, "card", "template.html");
  mkdirSync(join(folder, "card"), { recursive: true });
  const repo = git(folder);
  for (const args of [["init", "-q"]]) repo.run(args);
  for (const version of ["v1", "v2"]) {
    writeFileSync(file, version);
    repo.run(["add", "-A"]);
    repo.run(["commit", "-q", "-m", version]);
  }
  const read = () => (existsSync(file) ? readFileSync(file, "utf8") : null);
  return { folder, file, repo, read, status: () => repo.run(["status", "--porcelain"]).output };
}

describe("LibraryGit.revert when git fails", () => {
  it.each([["a committed folder", "v2"], ["an uncommitted change", "v3"]])("leaves %s as it was while the index is locked", (_name, words) => {
    const lib = library();
    writeFileSync(lib.file, words);
    const lock = join(lib.folder, ".git", "index.lock");
    writeFileSync(lock, "");
    expect(lib.repo.revert("card", "component card")).not.toBeNull();
    expect(lib.read()).toBe(words);
    rmSync(lock);
    expect(lib.repo.revert("card", "component card")).toBeNull();
    expect(lib.read()).toBe(words === "v3" ? "v2" : "v1");
    expect(lib.status()).toBe("");
    expect(readdirSync(join(lib.folder, ".git")).filter((name) => name.startsWith("botling-revert"))).toEqual([]);
  });

  it.each(["checkout", "commit"])("puts the folder and the index back when %s fails", (step) => {
    let failing = false;
    class Flaky extends LibraryGit {
      override run(args: string[]) { return failing && args[0] === step ? { ok: false, output: "no" } : super.run(args); }
    }
    const lib = library((folder) => new Flaky(folder));
    failing = true;
    expect(lib.repo.revert("card", "component card")).not.toBeNull();
    expect(lib.read()).toBe("v2");
    expect(lib.status()).toBe("");
  });

  it("reverts nothing when the uncommitted changes cannot be committed", () => {
    let failures = 0;
    class Flaky extends LibraryGit {
      override run(args: string[]) { return failures && args[0] === "commit" ? (failures--, { ok: false, output: "no" }) : super.run(args); }
    }
    const lib = library((folder) => new Flaky(folder));
    writeFileSync(lib.file, "v3");
    failures = 1;
    expect(lib.repo.revert("card", "component card")).toContain("nothing was reverted");
    expect(lib.read()).toBe("v3");
  });

  it.each(["rm", "commit"])("keeps a component with no earlier version, ignored files and all, when %s fails", (step) => {
    let failing = false;
    class Flaky extends LibraryGit {
      override run(args: string[]) { return failing && args[0] === step ? { ok: false, output: "no" } : super.run(args); }
    }
    const lib = library((folder) => new Flaky(folder));
    const added = join(lib.folder, "new", "template.html"), ignored = join(lib.folder, "new", "ignored.txt");
    mkdirSync(join(lib.folder, "new"));
    writeFileSync(join(lib.folder, ".gitignore"), "ignored.txt\n");
    writeFileSync(added, "only");
    writeFileSync(ignored, "local");
    lib.repo.run(["add", "-A"]);
    lib.repo.run(["commit", "-q", "-m", "new"]);
    failing = true;
    expect(lib.repo.revert("new", "component new")).not.toBeNull();
    expect([readFileSync(added, "utf8"), readFileSync(ignored, "utf8")]).toEqual(["only", "local"]);
    expect(lib.status()).toBe("");
    failing = false;
    expect(lib.repo.revert("new", "component new")).toBeNull();
    expect([existsSync(added), readFileSync(ignored, "utf8")]).toEqual([false, "local"]);
  });
});
