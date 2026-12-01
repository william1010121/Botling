// Atomic-file locks: a lock left by a dead process is broken; a live holder's is respected.
import { describe, expect, it } from "vitest";
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "../../src/core/durable/atomic";
import { tempDir } from "../helpers";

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
