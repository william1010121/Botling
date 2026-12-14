// The `Host` alias lister for the satellite setup (card R03): only `Host` and `Include`, no wildcards, no alias ssh.ts
// would refuse, includes followed once.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { listHostAliases } from "../../src/server/satellites/ssh-hosts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "r03-hosts-"));
  mkdirSync(join(home, ".ssh", "conf.d"), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const write = (rel: string, text: string) => writeFileSync(join(home, ".ssh", rel), text);

it("lists Host aliases in order, from the file and its includes, without wildcards, negations or unusable names", () => {
  write("config", [
    "# comment",
    "Host buildbox gpu-01.lab",
    "  HostName 10.0.0.2",
    "Host *.internal !secret web?",
    "host=lower-case-keyword",
    "Host \"quoted-name\" bad;alias -oProxyCommand=x %h -p",
    "Include conf.d/*.conf",
    "Include ~/.ssh/extra",
    "Include config", // a loop back to this file
    "Match host foo",
    "Host buildbox", // a repeat
    "",
  ].join("\n"));
  write("conf.d/a.conf", "Host from-a\nInclude ../config\n");
  write("conf.d/b.conf", "Host from-b\n");
  write("conf.d/skip.txt", "Host not-included\n");
  write("extra", "HOST from-extra\n");
  expect(listHostAliases(join(home, ".ssh", "config"), home)).toEqual([
    "buildbox", "gpu-01.lab", "lower-case-keyword", "quoted-name", "from-a", "from-b", "from-extra",
  ]);
});

it("a missing file, a folder or a FIFO under an included name is skipped without blocking", () => {
  mkdirSync(join(home, ".ssh", "folder"));
  execFileSync("mkfifo", [join(home, ".ssh", "fifo")]);
  write("config", "Include folder\nInclude fifo\nInclude missing\nHost after\n");
  expect(listHostAliases(join(home, ".ssh", "config"), home)).toEqual(["after"]);
  expect(listHostAliases(join(home, ".ssh", "none"), home)).toEqual([]);
});

it("a file over the size cap is skipped", () => {
  write("config", "Include big\nHost small\n");
  write("big", `Host big\n${"# x\n".repeat(300_000)}`);
  expect(listHostAliases(join(home, ".ssh", "config"), home)).toEqual(["small"]);
});
