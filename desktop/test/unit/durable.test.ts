// Atomic-file locks: a lock left by a dead process is broken; a live holder's is respected.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "../../src/core/durable/atomic";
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
    { boundary: "writeSync", cleanupFailure: "none" },
    { boundary: "fsyncSync", cleanupFailure: "none" },
    { boundary: "writeSync", cleanupFailure: "closeSync" },
    { boundary: "writeSync", cleanupFailure: "rmSync" },
  ] as const)("preserves the original $boundary error (cleanup failure: $cleanupFailure)", (scenario) => {
    const dir = tempDir("durable-write-failure");
    const target = join(dir, "settings.json");
    const committed = Buffer.from([0, 0xff, 0x41]);
    writeFileSync(target, committed);
    const failure = Object.assign(new Error("disk full"), { code: "ENOSPC" });
    vi.spyOn(fs, scenario.boundary).mockImplementationOnce(() => { throw failure; });

    const close = fs.closeSync;
    if (scenario.cleanupFailure === "closeSync") {
      vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
        close(fd);
        throw new Error("close failed");
      });
    }
    if (scenario.cleanupFailure === "rmSync") {
      vi.spyOn(fs, "rmSync").mockImplementationOnce(() => { throw new Error("removal failed"); });
    }

    let thrown: unknown;
    try { writeFileAtomic(target, "replacement"); } catch (error) { thrown = error; }

    expect(thrown).toBe(failure);
    expect(readFileSync(target)).toEqual(committed);
    const staged = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    expect(staged).toHaveLength(scenario.cleanupFailure === "rmSync" ? 1 : 0);
    if (scenario.cleanupFailure === "rmSync") {
      expect(fs.rmSync).toHaveBeenCalledOnce();
    }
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

    expect(() => writeFileAtomic(target, "replacement")).toThrow();

    expect(readdirSync(dir)).toEqual(["settings.json"]);
    expect(lstatSync(target).isDirectory()).toBe(true);
  });
});
