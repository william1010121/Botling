// Atomic-file locks: a lock left by a dead process is broken; a live holder's is respected.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "../../src/core/durable/atomic";
import { DesktopShellStorage } from "../../src/main/shell-storage";
import { writeToken } from "../../src/server/session/paths";
import { tempDir } from "../helpers";

vi.mock("node:fs", async (original) => ({ ...await original<typeof fs>() }));
afterEach(() => vi.restoreAllMocks());

describe("durable file locks", () => {
  it("a lock left by a dead process is broken; a live holder's is respected", () => {
    const dir = tempDir("durable");
    const store = join(dir, "jobs.json");
    writeFileSync(`${store}.lock`, JSON.stringify({ pid: 999_999, boot: "gone", at: Date.now() }));
    expect(withFileLock(store, () => 1)).toBe(1);
    writeFileSync(`${store}.lock`, JSON.stringify({ pid: process.pid, boot: "someone-else", at: Date.now() }));
    expect(() => withFileLock(store, () => 1, { timeoutMs: 200 })).toThrow(/Could not lock/);
  });
});

describe("durable file writes", () => {
  it.each([
    { boundary: "writeFileSync", cleanupFailure: "none" },
    { boundary: "fsyncSync", cleanupFailure: "none" },
    { boundary: "closeSync", cleanupFailure: "none" },
    { boundary: "writeFileSync", cleanupFailure: "closeSync" },
    { boundary: "writeFileSync", cleanupFailure: "rmSync" },
  ] as const)("preserves the original $boundary error (cleanup failure: $cleanupFailure)", (scenario) => {
    const dir = tempDir("durable-write-failure");
    const target = join(dir, "settings.json");
    const committed = Buffer.from([0, 0xff, 0x41]);
    writeFileSync(target, committed);
    const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    const open = vi.spyOn(fs, "openSync");
    const realClose = fs.closeSync;
    const close = vi.spyOn(fs, "closeSync");
    if (scenario.boundary !== "closeSync") {
      vi.spyOn(fs, scenario.boundary).mockImplementationOnce(() => { throw failure; });
    }

    if (scenario.boundary === "closeSync" || scenario.cleanupFailure === "closeSync") {
      const closeFailure = scenario.boundary === "closeSync" ? failure : new Error("close failed");
      close.mockImplementationOnce((fd) => {
        realClose(fd);
        throw closeFailure;
      });
    }
    if (scenario.cleanupFailure === "rmSync") {
      vi.spyOn(fs, "rmSync").mockImplementationOnce(() => { throw new Error("removal failed"); });
    }

    let thrown: unknown;
    try { writeFileAtomic(target, "replacement"); } catch (error) { thrown = error; }

    expect(thrown).toBe(failure);
    expect(open.mock.results).toEqual([{ type: "return", value: expect.any(Number) }]);
    expect(close).toHaveBeenCalledExactlyOnceWith(open.mock.results[0]?.value);
    expect(readFileSync(target)).toEqual(committed);
    const staged = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    expect(staged).toHaveLength(scenario.cleanupFailure === "rmSync" ? 1 : 0);
    if (scenario.cleanupFailure === "rmSync") {
      expect(fs.rmSync).toHaveBeenCalledOnce();
    }
  });

  it("checks directory identity again before committing and cleans up if the check throws", () => {
    const dir = tempDir("durable-directory-race");
    const target = join(dir, "settings.json");
    writeFileSync(target, "committed");
    const failure = new Error("Directory was replaced");
    const check = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw failure; });

    expect(() => writeFileAtomic(target, "replacement", check)).toThrow(failure);
    expect(readFileSync(target, "utf8")).toBe("committed");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });

  it("refuses to rename a symlink swapped in for its staging file", () => {
    const dir = tempDir("durable-staging-race");
    const outside = tempDir("durable-staging-outside");
    const target = join(dir, "settings.json");
    const referent = join(outside, "referent");
    writeFileSync(target, "committed");
    writeFileSync(referent, "outside bytes");
    const check = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      const staged = join(dir, readdirSync(dir).find(name => name.endsWith(".tmp"))!);
      fs.renameSync(staged, join(outside, "moved"));
      symlinkSync(referent, staged);
    });

    expect(() => writeFileAtomic(target, "replacement", check)).toThrow(/staging file changed/);
    expect(readFileSync(target, "utf8")).toBe("committed");
    expect(readFileSync(referent, "utf8")).toBe("outside bytes");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });

  it("replaces a target symlink without modifying its referent", () => {
    const dir = tempDir("durable-symlink");
    const target = join(dir, "settings.json");
    const outside = join(tempDir("durable-outside"), "settings.json");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, target);

    writeFileAtomic(target, "replacement");

    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("replacement");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });

  it("removes its staging file when the target directory rejects the rename", () => {
    const dir = tempDir("durable-rename");
    const target = join(dir, "settings.json");
    mkdirSync(target);
    const open = vi.spyOn(fs, "openSync");
    const close = vi.spyOn(fs, "closeSync");

    expect(() => writeFileAtomic(target, "replacement")).toThrow();

    expect(open.mock.results).toEqual([{ type: "return", value: expect.any(Number) }]);
    expect(close).toHaveBeenCalledExactlyOnceWith(open.mock.results[0]?.value);
    expect(readdirSync(dir)).toEqual(["settings.json"]);
    expect(lstatSync(target).isDirectory()).toBe(true);
  });
});

// A nearly full disk (or a file size limit) makes one write() take part of the text and report success.
describe("short writes", () => {
  const shortWrites = () => {
    const write = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, text: string) => write(fd, text.slice(0, 4))) as typeof fs.writeSync);
  };

  it("an atomic file holds the whole text", () => {
    const target = join(tempDir("durable-short"), "settings.json");
    shortWrites();
    writeFileAtomic(target, "replacement");
    expect(readFileSync(target, "utf8")).toBe("replacement");
  });

  it("a lock file holds its whole owner record", () => {
    const store = join(tempDir("durable-short-lock"), "jobs.json");
    shortWrites();
    const owner = withFileLock(store, () => readFileSync(`${store}.lock`, "utf8"));
    expect(JSON.parse(owner)).toMatchObject({ pid: process.pid });
  });

  it("shell storage holds the whole text", () => {
    const storage = new DesktopShellStorage(tempDir("durable-short-shell"));
    shortWrites();
    storage.save("plugin", JSON.stringify({ key: "value" }));
    expect(storage.load("plugin")).toBe(JSON.stringify({ key: "value" }));
  });

  it("the server token file holds the whole token", () => {
    const file = join(tempDir("durable-short-token"), "botlingd.token");
    shortWrites();
    const token = writeToken(file);
    expect(readFileSync(file, "utf8")).toBe(token);
  });

  it("a write that stops partway throws, keeps the old file and leaves no temp file", () => {
    const dir = tempDir("durable-partial");
    const target = join(dir, "settings.json");
    writeFileSync(target, "committed");
    const failure = Object.assign(new Error("file too large"), { code: "EFBIG" });
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((fd) => {
      write(fd, "repl");
      throw failure;
    });

    expect(() => writeFileAtomic(target, "replacement")).toThrow(failure);
    expect(readFileSync(target, "utf8")).toBe("committed");
    expect(readdirSync(dir)).toEqual(["settings.json"]);
  });

  // Each writer with a good file in place, stopped partway through its next write.
  const stopPartway = (failure: Error) => {
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce((fd, text) => {
      write(fd, String(text).slice(0, 4));
      throw failure;
    });
  };

  it("shell storage keeps the old file and leaves no temp file when a write stops partway", () => {
    const dir = tempDir("durable-partial-shell");
    const storage = new DesktopShellStorage(dir);
    storage.save("plugin", JSON.stringify({ key: "old" }));
    const before = readdirSync(dir, { recursive: true });
    const failure = new Error("disk full");
    stopPartway(failure);
    expect(() => storage.save("plugin", JSON.stringify({ key: "new" }))).toThrow(failure);
    expect(storage.load("plugin")).toBe(JSON.stringify({ key: "old" }));
    expect(readdirSync(dir, { recursive: true })).toEqual(before);
  });

  it("the server token file keeps the old token when a write stops partway", () => {
    const file = join(tempDir("durable-partial-token"), "botlingd.token");
    const token = writeToken(file);
    const failure = new Error("disk full");
    stopPartway(failure);
    expect(() => writeToken(file)).toThrow(failure);
    expect(readFileSync(file, "utf8")).toBe(token);
  });

  it.each(["writeFileSync", "fsyncSync"] as const)("a lock whose record fails at %s is removed, so the next caller gets it at once", (boundary) => {
    const dir = tempDir("durable-partial-lock");
    const store = join(dir, "jobs.json");
    const failure = new Error("disk full");
    if (boundary === "writeFileSync") stopPartway(failure);
    else vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw failure; });
    const body = vi.fn(() => 1);
    expect(() => withFileLock(store, body)).toThrow(failure);
    expect(body).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
    expect(withFileLock(store, body, { timeoutMs: 0 })).toBe(1);
  });

  it("a failed lock record never removes a lock another process put in its place", () => {
    const store = join(tempDir("durable-taken-lock"), "jobs.json");
    const other = JSON.stringify({ pid: process.pid, boot: "someone-else", at: Date.now() });
    const failure = new Error("disk full");
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      fs.renameSync(`${store}.lock`, `${store}.moved`);
      fs.writeFileSync(`${store}.lock`, other);
      throw failure;
    });
    expect(() => withFileLock(store, () => 1)).toThrow(failure);
    expect(readFileSync(`${store}.lock`, "utf8")).toBe(other);
  });
});
