// @vitest-environment node
// `api.storage` (Web/host/src/api.ts): only a missing storage.json is empty. A damaged one is renamed to a backup
// of its own (storage.json.bad-<time>, never written over), one that cannot be renamed or read is never replaced, and
// a save is one rename. The host's "log" note reaches the core's log (desktop/src/core/plugins/host-events.ts).
import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApi } from "../../../Web/host/src/api";
import { newLoaded, type HostSide } from "../../../Web/host/src/api-types-botling";
import { notified } from "../../src/core/plugins/host-events";
import { tempDir } from "../helpers";

// The one failure a real folder cannot make alone: renaming the damaged file fails while a save would still work.
const fail = vi.hoisted(() => ({ backupRename: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, renameSync: (from: string, to: string) => {
    if (fail.backupRename && to.includes(".bad-")) throw new Error("EPERM");
    fs.renameSync(from, to);
  } };
});
afterEach(() => { fail.backupRename = false; vi.restoreAllMocks(); });

function open(dir: string) {
  const notes: { method: string; params: any }[] = [];
  const host: HostSide = { request: async () => null, notify: (method, params) => notes.push({ method, params }), announceLater: () => {}, announceNow: () => {} };
  const { storage } = createApi(host, newLoaded({ name: "p", version: "1.0.0", main: "", fingerprint: "1", settings: {}, storageDir: dir }));
  return { storage, notes };
}

const fileIn = (dir: string) => join(dir, "storage.json");
const backupsIn = (dir: string) => readdirSync(dir).filter((file) => file.startsWith("storage.json.bad-")).sort();

describe("plugin storage", () => {
  it("a missing file is empty, with no backup and no log line", () => {
    const dir = tempDir("plugin-storage-");
    const { storage, notes } = open(dir);
    expect(storage.get("a")).toBeUndefined();
    storage.set("a", 1);
    expect(JSON.parse(readFileSync(fileIn(dir), "utf8"))).toEqual({ a: 1 });
    expect(readdirSync(dir)).toEqual(["storage.json"]);
    expect(notes).toEqual([]);
  });

  it.each(['{"a": 1, "secret-ish', "", "null", "[1,2]", "7", '"text"'])("content %j is set aside as it was, logged once, and the plugin goes on", (content) => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), content);
    const { storage, notes } = open(dir);
    expect(storage.get("a")).toBeUndefined();
    storage.set("b", 2);
    expect(storage.get("b")).toBe(2);
    expect(backupsIn(dir)).toHaveLength(1);
    expect(readFileSync(join(dir, backupsIn(dir)[0]!), "utf8")).toBe(content);
    expect(JSON.parse(readFileSync(fileIn(dir), "utf8"))).toEqual({ b: 2 });
    expect(notes).toEqual([{ method: "log", params: { plugin: "p", text: expect.stringContaining(backupsIn(dir)[0]!) } }]);
    expect(notes[0]!.params.text).not.toContain("secret-ish");
  });

  it("every damaged file gets its own backup, even within one millisecond, and saving goes on", () => {
    const dir = tempDir("plugin-storage-");
    vi.spyOn(Date, "now").mockReturnValue(5);
    for (const content of ["first", "second", "third"]) {
      writeFileSync(fileIn(dir), content);
      const { storage } = open(dir);
      expect(storage.get("a")).toBeUndefined();
      storage.set("a", content);
      expect(storage.get("a")).toBe(content);
    }
    expect(backupsIn(dir).map((file) => readFileSync(join(dir, file), "utf8"))).toEqual(["first", "second", "third"]);
  });

  it("a damaged file that cannot be renamed is left as it is and nothing is saved", () => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), "damaged");
    fail.backupRename = true;
    const { storage, notes } = open(dir);
    expect(storage.get("a")).toBeUndefined();
    expect(() => storage.set("a", 1)).toThrow("could not be renamed");
    expect(readFileSync(fileIn(dir), "utf8")).toBe("damaged");
    expect(readdirSync(dir)).toEqual(["storage.json"]);
    expect(notes).toHaveLength(1);
  });

  // Root reads anything, so the refusal cannot be made there.
  it.skipIf(process.getuid?.() === 0)("a file that cannot be read is not replaced, and is read again later", () => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), '{"a":1}');
    chmodSync(fileIn(dir), 0o200);
    const { storage } = open(dir);
    expect(() => storage.get("a")).toThrow("EACCES");
    expect(() => storage.set("b", 2)).toThrow("EACCES");
    chmodSync(fileIn(dir), 0o600);
    expect(readFileSync(fileIn(dir), "utf8")).toBe('{"a":1}');
    expect(backupsIn(dir)).toEqual([]);
    expect(storage.get("a")).toBe(1);
  });

  it("a save replaces the file by a rename and leaves no temporary file", () => {
    const dir = tempDir("plugin-storage-");
    writeFileSync(fileIn(dir), '{"a":1}');
    const before = statSync(fileIn(dir)).ino;
    open(dir).storage.set("b", 2);
    expect(statSync(fileIn(dir)).ino).not.toBe(before);
    expect(readdirSync(dir)).toEqual(["storage.json"]);
  });

  it("a save that fails changes nothing, and the next one goes on", () => {
    const dir = tempDir("plugin-storage-");
    const { storage } = open(dir);
    storage.set("a", 1);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => storage.set("a", circular)).toThrow("circular");
    expect(storage.get("a")).toBe(1);
    storage.set("b", 2);
    expect(JSON.parse(readFileSync(fileIn(dir), "utf8"))).toEqual({ a: 1, b: 2 });
  });

  it("the host's log note becomes one line in the core's log", () => {
    const lines: string[] = [];
    const core = { options: { world: { log: (line: string) => lines.push(line) } }, loaded: (name: string) => (name === "p" ? { manifest: { name } } : null) };
    notified.call(core as never, "log", { plugin: "p", text: "set aside\nas a backup" });
    notified.call(core as never, "log", { plugin: "other", text: "no" });
    notified.call(core as never, "log", { plugin: "p", text: 7 });
    expect(lines).toEqual(["plugin p: set aside as a backup"]);
    notified.call(core as never, "log", { plugin: "p", text: "x".repeat(5_000) });
    expect(lines[1]).toBe(`plugin p: ${"x".repeat(1_000)}`);
  });
});
